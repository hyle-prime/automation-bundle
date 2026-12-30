import type { BrowserProvider, LogRecord } from "../../core/types.js";
import { chatGptLoginManualAction, displayHelperVersion, helperMismatchMessage } from "../../core/chatgptLoginManualAction.js";

type ChatGptLogDetails = {
  provider?: BrowserProvider;
  instanceId?: string;
  profileId?: string;
  itemId?: string;
  helperVersion?: string;
  expectedHelperVersion?: string;
  diagnostic?: boolean;
  helperRuntimeVerified?: boolean;
  chatgptStatus?: string;
  account?: string;
  nonceMasked?: string;
  extensionEvent?: string;
  notes?: string;
};

type ChatGptStatusRow = {
  key: string;
  provider: BrowserProvider | "unknown";
  instanceId: string;
  profileId: string;
  profile: string;
  account: string;
  nonce: string;
  create: string;
  browser: string;
  extension: string;
  helperVerified: boolean;
  login: string;
  notes: string;
  manualAction?: ReturnType<typeof chatGptLoginManualAction>;
};

function chatGptDetails(details: unknown): ChatGptLogDetails {
  if (!details || typeof details !== "object") return {};
  const record = details as Record<string, unknown>;
  return {
    provider: record.provider === "gologin" || record.provider === "gpm" ? record.provider : undefined,
    instanceId: typeof record.instanceId === "string" ? record.instanceId : undefined,
    profileId: typeof record.profileId === "string" ? record.profileId : undefined,
    itemId: typeof record.itemId === "string" ? record.itemId : undefined,
    expectedHelperVersion: typeof record.expectedHelperVersion === "string" ? record.expectedHelperVersion : undefined,
    diagnostic: record.diagnostic === true,
    helperRuntimeVerified: typeof record.helperRuntimeVerified === "boolean" ? record.helperRuntimeVerified : undefined,
    helperVersion: typeof record.helperVersion === "string" ? record.helperVersion : undefined,
    chatgptStatus: typeof record.chatgptStatus === "string" ? record.chatgptStatus : undefined,
    account: typeof record.account === "string" ? record.account : undefined,
    nonceMasked: typeof record.nonceMasked === "string" ? record.nonceMasked : undefined,
    extensionEvent: typeof record.extensionEvent === "string" ? record.extensionEvent : undefined,
    notes: typeof record.notes === "string" ? record.notes : undefined
  };
}

const runtimeEvents = new Set(["hello", "presence", "beacon", "state", "result", "account_released", "totp_released", "automation_receipt"]);

export function countVerifiedGpmProfiles(logs: LogRecord[], instanceId: string): number {
  return buildChatGptRows(logs, instanceId).filter(row =>
    row.provider === "gpm" && row.instanceId === instanceId && row.profileId && row.helperVerified
  ).length;
}

export function buildChatGptRows(logs: LogRecord[], fallbackInstanceId: string): ChatGptStatusRow[] {
  const rows = new Map<string, ChatGptStatusRow>();
  const ensure = (profile: string, provider: BrowserProvider | "unknown", instanceId: string, profileId: string, itemId = "") => {
    const key = `${provider}:${instanceId || "default"}:${profileId || itemId || profile}`;
    const existing = rows.get(key);
    if (existing) return existing;
    const pendingEntry = [...rows.entries()].find(([, row]) => row.provider === provider
      && row.instanceId === instanceId
      && row.profile === profile
      && !row.profileId);
    if (pendingEntry && profileId) {
      const [pendingKey, pendingRow] = pendingEntry;
      rows.delete(pendingKey);
      const upgraded = { ...pendingRow, key, profileId };
      rows.set(key, upgraded);
      return upgraded;
    }
    const row: ChatGptStatusRow = {
      key,
      provider,
      instanceId,
      profileId,
      profile,
      account: "",
      nonce: "",
      create: "pending",
      browser: "",
      extension: "",
      helperVerified: false,
      login: "",
      notes: ""
    };
    rows.set(key, row);
    return row;
  };

  for (const log of logs) {
    if (!log.profile) continue;
    if (!log.action.startsWith("chatgpt:") && !log.action.startsWith("create:")) continue;
    const details = chatGptDetails(log.details);
    if (details.diagnostic || log.action === "chatgpt:input-telemetry") continue;
    const provider = details.provider
      ?? ((log as LogRecord & { provider?: BrowserProvider }).provider)
      ?? "unknown";
    const profileId = details.profileId ?? log.profileId ?? "";
    const instanceId = details.instanceId ?? (provider === "gpm" ? fallbackInstanceId : "");
    const row = ensure(log.profile, provider, instanceId, profileId, details.itemId);
    if (log.action === "create:complete") row.create = log.status;
    if (!log.action.startsWith("chatgpt:")) continue;
    if (details.account) row.account = details.account;
    if (details.nonceMasked) row.nonce = details.nonceMasked;
    const status = details.chatgptStatus ?? log.action.replace("chatgpt:", "");
    const actual = details.helperVersion;
    const expected = details.expectedHelperVersion;
    const runtimeEvent = runtimeEvents.has(details.extensionEvent ?? "") && details.helperRuntimeVerified !== false
      && Boolean(profileId || provider !== "gpm");
    const mismatch = status === "extension_not_reloaded"
      || Boolean(runtimeEvent && expected && actual && actual !== expected);
    const verified = Boolean(runtimeEvent && actual && actual === expected
      && displayHelperVersion(actual) === actual && actual !== "unrecognized");
    if (status === "starting_profile") {
      row.helperVerified = false;
      row.extension = "";
      row.login = "";
      row.manualAction = undefined;
      row.notes = "";
    }
    if (["starting_profile", "browser_started", "profile_opened"].includes(status)) row.browser = status;
    if (mismatch) {
      row.helperVerified = false;
      row.extension = "Version mismatch";
      row.login = "extension_not_reloaded";
      row.manualAction = {
        label: "Helper rejected",
        message: helperMismatchMessage(actual, expected)
      };
      row.notes = row.manualAction.message;
      continue;
    }
    // A later browser-start log or an unbound report cannot clear a rejection.
    if (row.login === "extension_not_reloaded") {
      if (!verified) continue;
      row.login = "";
      row.manualAction = undefined;
      row.notes = "";
    }
    if (verified) {
      row.helperVerified = true;
      row.extension = `Helper ${actual} verified`;
    } else if (!row.helperVerified) {
      if (actual) row.extension = `Helper ${displayHelperVersion(actual)} (unverified)`;
      else if (details.extensionEvent) row.extension = details.extensionEvent;
      else if (status === "chatgpt_tab_ready" || status === "bridge_started") row.extension = status;
    }
    if (row.manualAction && ["presence", "beacon", "hello"].includes(details.extensionEvent ?? "")
      && !chatGptLoginManualAction(status, details.notes ?? log.message)) continue;
    if ([
      "filling_email", "filling_password", "filling_totp", "login_success", "already_logged_in",
      "claim_offer_waiting_for_user", "claim_offer_completed", "invalid_credentials", "invalid_totp",
      "failed", "manual_action_required", "proxy_or_page_slow"
    ].includes(status)) {
      if (row.manualAction) row.notes = "";
      row.login = status;
      row.manualAction = chatGptLoginManualAction(status, details.notes ?? log.message);
    }
    row.notes = row.manualAction?.message ?? log.message ?? row.notes;
  }

  return [...rows.values()];
}
