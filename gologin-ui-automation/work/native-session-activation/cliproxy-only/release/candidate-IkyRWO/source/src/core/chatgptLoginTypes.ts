export type ChatGptLoginState =
  | "boot"
  | "self_test"
  | "chatgpt_logged_out_home"
  | "email_step"
  | "email_verification_step"
  | "password_step"
  | "totp_step"
  | "registration_signup_home"
  | "registration_email_step"
  | "registration_password_choice"
  | "registration_password_step"
  | "registration_otp_step"
  | "registration_profile_step"
  | "registration_onboarding_step"
  | "registration_waiting_auth"
  | "registration_mfa_settings"
  | "registration_mfa_email_otp_step"
  | "registration_mfa_setup"
  | "registration_account_exists"
  | "registration_invalid_input"
  | "registration_otp_expired"
  | "offer_prompt"
  | "logged_in"
  | "manual_action_required"
  | "offer_missing"
  | "proxy_or_page_slow"
  | "invalid_credentials"
  | "invalid_totp"
  | "unknown";

export type ChatGptLoginJobStatus =
  | "queued"
  | "starting_profile"
  | "browser_started"
  | "chatgpt_tab_ready"
  | "extension_runtime_ok"
  | "extension_not_reloaded"
  | "waiting_for_bridge_or_nonce"
  | "already_logged_in"
  | "filling_email"
  | "filling_password"
  | "filling_totp"
  | "login_success"
  | "manual_login_observed"
  | "claim_offer_waiting_for_user"
  | "claim_offer_completed"
  | "manual_action_required"
  | "offer_missing"
  | "proxy_slow_rotating"
  | "proxy_slow_retrying"
  | "invalid_credentials"
  | "invalid_totp"
  | "proxy_or_page_slow"
  | "page_timeout"
  | "stopped"
  | "failed";

export interface ChatGptAccountInput {
  username: string;
  password: string;
  totpSecret: string;
}

export interface SafeChatGptAccountPreview {
  username: string;
  passwordMasked: "***";
  totpSecretMasked: "***";
}

export interface CreatedProfileSummary {
  name: string;
  profileId?: string;
  cdpPort?: number;
  extensionNonce?: string;
  bootstrapAttemptId?: string;
  startupUrl?: string;
}

export interface ChatGptAutoLoginOptions {
  enabled: boolean;
  accountsText?: string;
  maxParallelLogin: number;
  allowAccountReuse?: boolean;
  autoArrangeProfileWindows?: boolean;
  startupUrlBase?: string;
  validationScenario?: "normal" | "pricing-start" | "return-from-facebook" | "resume-password" | "resume-totp" | "stop-start-resume";
  /** Optional complete owned-window set for continuous Auto Create placement. */
  placementProfileNames?: string[];
}

export interface ChatGptLoginRequest {
  profileName: string;
  profileCdpPort?: number;
  account: ChatGptAccountInput;
  options: {
    maxPageLoadMs: number;
    retryTotpOnce: boolean;
    rotateProxyOnSlow: boolean;
    rotateProxyRetryCount: 1;
    keepBrowserOpen: true;
  };
}

export interface ChatGptLoginResult {
  reasonCode?: string;
  profile: string;
  username: string;
  status: ChatGptLoginJobStatus;
  state: ChatGptLoginState;
  attempts: number;
  proxyRotateUsed: boolean;
  message?: string;
}

export interface ChatGptLoginBatchResult {
  status: "success" | "partial" | "failed" | "stopped";
  total: number;
  success: number;
  manualActionRequired: number;
  failed: number;
  stopped: number;
  results: ChatGptLoginResult[];
}
