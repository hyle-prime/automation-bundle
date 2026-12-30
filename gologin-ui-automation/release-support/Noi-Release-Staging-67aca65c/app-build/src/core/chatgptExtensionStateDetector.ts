export type ChatGptExtensionState =
  | "boot"
  | "logged_out_home"
  | "email_step"
  | "email_verification_step"
  | "password_step"
  | "totp_step"
  | "offer_prompt"
  | "logged_in"
  | "manual_action_required"
  | "invalid_credentials"
  | "invalid_totp"
  | "page_timeout"
  | "unknown";

export interface ChatGptExtensionSnapshot {
  url: string;
  bodyText: string;
  visibleSelectors: string[];
}

const CHATGPT_PROFILE_CONTROLS = [
  "[data-testid=\"accounts-profile-button\"]",
  "[data-testid=\"profile-button\"]",
  "button[aria-label=\"Open profile menu\"][aria-haspopup=\"menu\"]"
] as const;

const CHATGPT_COMPOSER_CONTROLS = [
  "#prompt-textarea",
  "[data-testid=\"composer-input\"]",
  "[role=\"textbox\"][aria-label=\"Chat with ChatGPT\"]",
  "div.ProseMirror[contenteditable=\"true\"]",
  "form[data-type=\"unified-composer\"]",
  "[data-testid=\"create-new-chat-button\"]",
  "[data-testid=\"model-switcher-dropdown-button\"]"
] as const;

export const CHATGPT_EXTENSION_SELECTORS = {
  offerControl: [
    'button[data-testid="select-plan-button-plus-upgrade"]',
    'button[aria-label="Claim offer"]',
    'button[aria-label="Claim free offer"]'
  ],
  loggedOutHome: [
    "button.wm-app-loginButton",
    "button.wm-sidebar-loginButton",
    "[data-testid=\"login-button\"]"
  ],
  emailInput: [
    "input[name=\"login_hint\"]",
    "input[name=\"email\"]",
    "input[name=\"username\"]",
    "input[type=\"email\"]",
    "input[autocomplete=\"username\"]",
    "input[autocomplete=\"email\"]",
    "input[aria-label=\"Email address\"]",
    "input[placeholder=\"Email address\"]",
    "input[placeholder=\"อีเมล\"]",
    "#email"
  ],
  passwordInput: [
    "input[name=\"current-password\"]",
    "input[type=\"password\"]",
    "input[placeholder=\"Password\"]"
  ],
  totpInput: [
    "input[name=\"code\"]",
    "input[autocomplete=\"one-time-code\"]",
    "input[placeholder=\"One-time code\"]",
    "input[inputmode=\"numeric\"]"
  ],
  loggedInProfileControl: CHATGPT_PROFILE_CONTROLS,
  loggedInComposerControl: CHATGPT_COMPOSER_CONTROLS,
  loggedInPositive: [...CHATGPT_PROFILE_CONTROLS, ...CHATGPT_COMPOSER_CONTROLS],
  loggedInNegative: [
    "button.wm-app-loginButton",
    "button.wm-sidebar-loginButton",
    "[data-testid=\"login-button\"]",
    "[data-testid=\"signup-button\"]"
  ]
} as const;

const MANUAL_CHALLENGE = /captcha|cloudflare|verify you are human|suspicious activity|suspicious login|phone verification|passkey|security key|account locked|too many attempts|unusual activity|help us protect your account/i;
const EMAIL_VERIFICATION = /email verification|check your email|enter code sent to your email/i;
const TRY_ANOTHER_METHOD = /try another method/i;
const INVALID_CREDENTIALS = /incorrect password|wrong password|invalid email|invalid credentials|couldn't find an account|could not find an account/i;
const INVALID_TOTP = /invalid code|incorrect code|code is incorrect|one-time code is incorrect/i;

function hasAny(visibleSelectors: string[], selectors: readonly string[]): boolean {
  return selectors.some((selector) => visibleSelectors.includes(selector));
}

function hasExactChatGptHostname(url: string): boolean {
  try {
    return new URL(url).hostname === "chatgpt.com";
  } catch {
    return false;
  }
}

export function classifyChatGptExtensionSnapshot(snapshot: ChatGptExtensionSnapshot): ChatGptExtensionState {
  const bodyText = snapshot.bodyText.replace(/\s+/g, " ");
  const hasTotpInput = hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.totpInput);
  if (MANUAL_CHALLENGE.test(bodyText) || /payment method|billing|checkout|subscribe|confirm purchase|complete purchase/i.test(bodyText) || (TRY_ANOTHER_METHOD.test(bodyText) && !hasTotpInput)) return "manual_action_required";
  if (/^https:\/\/auth\.openai\.com\/email-verification(?:[/?#]|$)/.test(snapshot.url)) return "email_verification_step";
  if (EMAIL_VERIFICATION.test(bodyText)) return "manual_action_required";
  if (INVALID_TOTP.test(bodyText)) return "invalid_totp";
  if (INVALID_CREDENTIALS.test(bodyText)) return "invalid_credentials";

  if (hasTotpInput) return "totp_step";
  if (hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.passwordInput)) return "password_step";
  if (hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.emailInput)) return "email_step";
  if (hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.loggedOutHome) || /\bLog in\b|\bLogin\b|ลงชื่อเข้าใช้/i.test(bodyText)) {
    return "logged_out_home";
  }

  const profileControl = hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.loggedInProfileControl);
  const composerControl = hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.loggedInComposerControl);
  const negativeLoggedIn = hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.loggedInNegative);
  const renderedLoginAction = /\bLog in\b|\bLogin\b|ลงชื่อเข้าใช้|\bSign up(?: for free)?\b/i.test(bodyText);
  const hasStrongAuthenticatedShell = hasExactChatGptHostname(snapshot.url)
    && profileControl
    && composerControl
    && !negativeLoggedIn
    && !renderedLoginAction;
  if (!hasStrongAuthenticatedShell) return "unknown";
  if (hasAny(snapshot.visibleSelectors, CHATGPT_EXTENSION_SELECTORS.offerControl)) {
    return "offer_prompt";
  }
  return "logged_in";
}
