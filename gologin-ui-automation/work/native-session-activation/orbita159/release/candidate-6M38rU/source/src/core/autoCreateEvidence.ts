/** Evidence is descriptive. Only an independently authorized reducer may act on it. */
const outcomes = [
  "success", "already_logged_in", "invalid_credentials", "invalid_totp", "manual_login_observed",
  "manual_action_required", "email_verification", "offer_upgrade", "offer_missing", "offer_verified",
  "offer_unconfirmed", "handoff_unconfirmed", "proxy_or_page_slow", "page_timeout", "missing_callback",
  "extension_not_reloaded", "failed", "stopped", "exhausted", "noi_rotation_unconfirmed", "unknown", "unrecognized"
] as const;
const reasons = [
  ...outcomes, "email_verification_after_totp", "unspecified", "email_verification_password_link_unavailable", "totp_code_unavailable",
  "noi_rotation_receipt_unconfirmed",
  "human_verification", "security_review", "payment_confirmation", "code_rejected", "mfa_totp_rejected",
  "auto_create_offer_gate_upgrade", "auto_create_offer_gate_unconfirmed", "auto_create_ctrl_shift_9_timeout",
  "auto_create_ctrl_shift_9_handoff_unconfirmed", "auto_create_ctrl_shift_9_rejected",
  "auto_create_ctrl_shift_9_exhausted", "auto_create_ctrl_shift_9_accepted", "login_deadline"
] as const;
type Outcome = typeof outcomes[number];
type Reason = typeof reasons[number];

export interface AutoCreateEvidence {
  outcome: Outcome;
  reasonCode: Reason;
  authentication: "success" | "already_logged_in" | "invalid_credentials" | "invalid_totp" | "manual_login_observed" | "unknown";
  offer: "upgrade" | "verified" | "missing" | "unconfirmed" | "unknown";
  handoff: "accepted" | "unconfirmed" | "unknown";
  confidence: "observed" | "unconfirmed" | "conflicting" | "missing";
  needsReview: boolean;
}

export function isEvidenceReason(value: unknown): value is Reason {
  return reasons.some(code => code === value);
}

/** Parse only protocol codes. Never persist free-form messages or the diagnostic suffix. */
export function safeLoginReason(value: unknown): Reason | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return "unrecognized";
  if (value === "login_success") return "success";
  if (value === "already_logged_in_preexisting") return "already_logged_in";
  if (value === "manual_action_unknown" || value === "manual_action_after_claim_offer_click") return "manual_action_required";
  if (value.startsWith("manual_action:")) {
    const code = value.slice("manual_action:".length).split(";", 1)[0];
    switch (code) {
      case "email_verification": case "email_verification_password_link_unavailable": case "email_verification_after_totp":
      case "human_verification": case "security_review": case "payment_confirmation": return code;
      default: return "manual_action_required";
    }
  }
  return isEvidenceReason(value) ? value : "unrecognized";
}

export function classifyEvidence(value: unknown, reason?: unknown): AutoCreateEvidence {
  const outcome = value === "login_success" ? "success" : value === undefined || value === null
    ? "missing_callback" : outcomes.find(code => code === value) ?? "unrecognized";
  const reasonCode = safeLoginReason(reason) ?? "unspecified";
  const auth = outcome === "success" || outcome === "already_logged_in" || outcome === "invalid_credentials"
    || outcome === "invalid_totp" || outcome === "manual_login_observed" ? outcome : "unknown";
  const unavailable = reasonCode === "totp_code_unavailable";
  const manual = reasonCode === "manual_action_required" || reasonCode === "payment_confirmation" || outcome === "manual_action_required" || outcome === "email_verification" || unavailable ||
    reasonCode === "email_verification" || reasonCode === "email_verification_after_totp" ||
    reasonCode === "email_verification_password_link_unavailable" ||
    reasonCode === "human_verification" || reasonCode === "security_review";
  const authReason = reasonCode === "code_rejected" || reasonCode === "mfa_totp_rejected" ? "invalid_totp" : reasonCode;
  const conflict = auth !== "unknown" && (
    (manual && !(unavailable && auth === "invalid_totp")) ||
    (["success", "already_logged_in", "invalid_credentials", "invalid_totp"].includes(authReason) && authReason !== auth)
  );
  const authentication = conflict || unavailable ? "unknown" : auth;
  const offer = outcome === "offer_upgrade" || reasonCode === "auto_create_offer_gate_upgrade" || reasonCode === "offer_upgrade"
    ? "upgrade" : outcome === "offer_unconfirmed" || reasonCode === "auto_create_offer_gate_unconfirmed" || reasonCode === "offer_unconfirmed"
    ? "unconfirmed" : outcome === "offer_missing" || reasonCode === "offer_missing" ? "missing"
    : outcome === "offer_verified" || reasonCode === "offer_verified" ? "verified" : "unknown";
  const handoff = outcome === "handoff_unconfirmed" || reasonCode === "handoff_unconfirmed" ? "unconfirmed"
    : reasonCode === "auto_create_ctrl_shift_9_accepted" ? "accepted"
    : reasonCode.startsWith("auto_create_ctrl_shift_9_") ? "unconfirmed" : "unknown";
  const needsReview = authentication === "unknown" || authentication === "manual_login_observed" ||
    handoff === "unconfirmed" || offer === "unconfirmed" || offer === "missing" || offer === "upgrade";
  return { outcome, reasonCode, authentication, offer, handoff, needsReview,
    confidence: conflict ? "conflicting" : outcome === "missing_callback" ? "missing" : needsReview ? "unconfirmed" : "observed" };
}

/** Rebuild, never spread, a stored record. Inconsistent or legacy records grant no evidence. */
export function normalizeEvidence(value: unknown): AutoCreateEvidence | undefined {
  if (!value || typeof value !== "object" || !("outcome" in value) || !("reasonCode" in value)) return undefined;
  const normalized = classifyEvidence(value.outcome, value.reasonCode);
  return Object.entries(normalized).every(([key, field]) => Object.hasOwn(value, key) && Reflect.get(value, key) === field)
    ? normalized : undefined;
}

export function evidenceLabel(evidence: AutoCreateEvidence): string {
  const safe = normalizeEvidence(evidence);
  if (!safe) return "Evidence unavailable";
  const fields: string[] = [safe.outcome];
  if (safe.reasonCode !== "unspecified" && safe.reasonCode !== safe.outcome) fields.push(safe.reasonCode);
  if (safe.confidence === "conflicting") fields.push("Conflicting reports");
  if (safe.needsReview) fields.push("Review required");
  return fields.join(" · ");
}

export const formatEvidence = evidenceLabel;
