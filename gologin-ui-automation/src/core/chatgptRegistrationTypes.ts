import type { BrowserProvider } from "./browserProviders/types.js";

export const DEFAULT_CHATGPT_REGISTRATION_PASSWORD = "Elon_bacca_musk_3000";
export const DEFAULT_CHATGPT_REGISTRATION_FULL_NAME = "ElonMusk";
export const DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE = "dr";
export const DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE = "2002-01-01";

export const CHATGPT_REGISTRATION_JOB_TIMEOUT_MS = 60 * 60_000;

export const REGISTRATION_EMAIL_PROVIDERS = {
  otpgmail: { label: "OtpGmail", serviceCode: DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE, keyVariable: "OTPGMAIL_API_KEY" },
  gmail94: { label: "Gmail94 (Gmail Store)", serviceCode: "chatgpt", keyVariable: "GMAIL94_API_KEY" }
} as const;

export type RegistrationEmailProviderId = keyof typeof REGISTRATION_EMAIL_PROVIDERS;

export function resolveRegistrationEmailProvider(value: unknown = "otpgmail"): RegistrationEmailProviderId {
  if (value === "otpgmail" || value === "gmail94") return value;
  throw new Error("Registration email provider must be otpgmail or gmail94.");
}

export type ChatGptRegistrationState =
  | "START"
  | "BROWSER_READY"
  | "SIGNUP_PAGE"
  | "EMAIL_SUBMITTED"
  | "PASSWORD_PAGE"
  | "PASSWORD_SUBMITTED"
  | "WAITING_OTP"
  | "OTP_RECEIVED"
  | "OTP_SUBMITTED"
  | "PROFILE_PAGE"
  | "PROFILE_SUBMITTED"
  | "ONBOARDING_PAGE"
  | "WAITING_AUTH"
  | "AUTHENTICATED"
  | "MFA_SETTINGS"
  | "MFA_EMAIL_VERIFY"
  | "MFA_SETUP"
  | "SUCCESS"
  | "INVALID_INPUT"
  | "ACCOUNT_EXISTS"
  | "OTP_TIMEOUT"
  | "OTP_INVALID"
  | "OTP_EXPIRED"
  | "NETWORK_ERROR"
  | "UNKNOWN_PAGE"
  | "AUTH_FAILED"
  | "HUMAN_CHECKPOINT"
  | "PROVIDER_ERROR"
  | "FAILED";

export type ChatGptRegistrationProxyMode = "direct" | "novproxy" | "cliproxy" | "pasted";

export interface ChatGptRegistrationProfileCreationInput {
  browserProvider?: BrowserProvider;
  gpmProfile?: import("./gpmCreationPolicy.js").GpmCreationSettings;
  proxyMode: ChatGptRegistrationProxyMode;
  country?: string;
  pastedProxyText?: string;
}

export interface ChatGptRegistrationInput {
  emailProvider?: RegistrationEmailProviderId;
  profileName?: string;
  profileCreation?: ChatGptRegistrationProfileCreationInput;
  quantity?: number;
  maxParallelRegistrations?: number;
  autoArrangeProfileWindows?: boolean;
  serviceCode: string;
  password: string;
  fullName: string;
  birthdate: string;
  headless: false;
  domTimeoutMs: number;
  otpTimeoutMs: number;
  authTimeoutMs: number;
  maxRetries: number;
}

export type ResolvedChatGptRegistrationInput = Omit<
  ChatGptRegistrationInput,
  "profileName" | "profileCreation"
> & {
  profileName: string;
};

export interface ChatGptRegistrationProfileSummary {
  profile: string;
  status: "running" | "stopped" | "unknown";
}

export interface ChatGptRegistrationHistoryEntry {
  state: ChatGptRegistrationState;
  timestamp: string;
  reason?: string;
}

export interface ChatGptRegistrationResult {
  run_id: string;
  profile_name: string;
  status: "success" | "failed" | "partial";
  state: ChatGptRegistrationState;
  started_at: string;
  finished_at: string;
  email?: string;
  provider_order_id?: string;
  email_provider?: RegistrationEmailProviderId;
  error_category?: string;
  message?: string;
  current_url?: string;
  screenshot_path?: string;
  diagnostic_path?: string;
  account_output_path?: string;
  retry_count: number;
  history: ChatGptRegistrationHistoryEntry[];
}

export interface OtpGmailServiceSummary {
  code: string | null;
  name: string | null;
  status: string | boolean | number | null;
  stock?: number | null;
}

export interface OtpGmailServiceListResult {
  configured: boolean;
  source: "env" | "env-local" | "none";
  services: OtpGmailServiceSummary[];
}

export interface OtpGmailLease {
  runId: string;
  orderId: string;
  email: string;
  orderCreatedAt: string;
  status: string;
  lastSeenOtpCount: number;
  usedOtpIndexes: number[];
  codeDeadlineAt?: string | null;
  rentExpiresAt?: string | null;
}

export interface OtpGmailOtpReceipt {
  runId: string;
  orderId: string;
  index: number;
  code: string;
  receivedAt?: string | null;
  observedAt: string;
}

export function isOtpGmailServiceAvailable(
  status: OtpGmailServiceSummary["status"],
  stock?: OtpGmailServiceSummary["stock"],
  quantity = 1
): boolean {
  if (status === false || status === 0 || (typeof stock === "number" && stock < quantity)) return false;
  return typeof status !== "string"
    || !/^(?:unavailable|disabled|inactive|sold[_ -]?out|out[_ -]?of[_ -]?stock|closed)$/i.test(
      status.trim()
    );
}

export function isRegistrationEmailServiceAvailable(
  providerId: RegistrationEmailProviderId,
  service: OtpGmailServiceSummary,
  quantity: number
): boolean {
  if (providerId === "otpgmail" && (
    !Number.isInteger(service.stock) || (service.stock ?? 0) < quantity
  )) return false;
  return isOtpGmailServiceAvailable(service.status, service.stock, quantity);
}

export interface ChatGptRegistrationJobResult {
  status: "success" | "partial" | "failed";
  result?: ChatGptRegistrationResult;
  profile: string;
  debugPort?: number;
  cleanup: "success" | "failed" | "not-started";
  message?: string;
}

export interface ChatGptRegistrationBatchItemResult {
  index: number;
  run_id: string;
  profile?: string;
  status: "success" | "partial" | "failed" | "stopped";
  result?: ChatGptRegistrationResult;
  cleanup: "success" | "failed" | "not-started";
  message?: string;
  error_category?: string;
}

export interface ChatGptRegistrationBatchJobResult {
  status: "success" | "partial" | "failed";
  total: number;
  success: number;
  partial: number;
  failed: number;
  stopped: number;
  profiles: string[];
  window_columns: number;
  auto_arrange_profile_windows: boolean;
  results: ChatGptRegistrationBatchItemResult[];
  message: string;
}
