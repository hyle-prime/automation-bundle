import type { Page } from "playwright";
import type { ChatGptLoginState } from "./chatgptLoginTypes.js";

export const CHATGPT_SELECTORS = {
  loggedOutHome: [
    'button.wm-app-loginButton',
    'button.wm-sidebar-loginButton',
    '[data-testid="login-button"]',
    'button:has-text("Log in")',
    'button:has-text("Login")'
  ],
  emailInput: [
    'input[name="login_hint"]',
    'input[name="email"]',
    'input[type="email"]',
    'input[aria-label="Email address"]',
    'input[placeholder="Email address"]',
    "#email"
  ],
  passwordInput: [
    'input[name="current-password"]',
    'input[type="password"]',
    'input[placeholder="Password"]',
    "#_R_35H1_-current-password"
  ],
  totpInput: [
    'input[name="code"]',
    'input[autocomplete="one-time-code"]',
    'input[placeholder="One-time code"]',
    'input[inputmode="numeric"]'
  ],
  loggedInProfile: [
    '[data-testid="accounts-profile-button"]'
  ],
  loggedInPrompt: [
    "#prompt-textarea",
    '[role="textbox"][aria-label="Chat with ChatGPT"]'
  ],
  loggedInPositive: [
    '[data-testid="create-new-chat-button"]',
    '[data-testid="model-switcher-dropdown-button"]'
  ],
  loggedOutNegative: [
    'button.wm-app-loginButton',
    'button.wm-sidebar-loginButton',
    '[data-testid="login-button"]',
    '[data-testid="signup-button"]',
    'button:has-text("Log in")',
    'button:has-text("Sign up for free")'
  ],
  submit: [
    'button[name="intent"]',
    'button[type="submit"]',
    'button:has-text("Continue")'
  ]
} as const;

export interface ChatGptStateDetails {
  state: ChatGptLoginState;
  selector?: string;
  url: string;
  reason?: string;
}

export interface ChatGptStateSnapshot {
  url: string;
  bodyText: string;
  visibleSelectors: string[];
}

const hardManualChallengePatterns = [
  { reason: "human_verification", pattern: /captcha|cloudflare|verify you are human/i },
  { reason: "security_review", pattern: /suspicious activity|suspicious login|account locked|too many attempts|unusual activity|help us protect your account/i },
  { reason: "email_verification", pattern: /email verification|check your email|enter code sent to your email/i },
  { reason: "phone_verification", pattern: /phone verification/i },
  { reason: "payment_confirmation", pattern: /payment method|payment confirmation|billing address|checkout|subscribe|confirm purchase|complete purchase/i }
] as const;

const alternateAuthMethodPattern = /passkey|security key|try another method/i;

const invalidCredentialPatterns = [
  /wrong email or password/i,
  /incorrect password/i,
  /invalid email or password/i,
  /invalid password/i,
  /couldn'?t find an account/i
];

const invalidTotpPatterns = [
  /invalid code/i,
  /incorrect code/i,
  /code is incorrect/i,
  /code is invalid/i,
  /verification code.*invalid/i
];

const allSelectors = [...new Set(Object.values(CHATGPT_SELECTORS).flat())];

function firstVisible(snapshot: ChatGptStateSnapshot, selectors: readonly string[]): string | undefined {
  return selectors.find((selector) => snapshot.visibleSelectors.includes(selector));
}

function hasVisible(snapshot: ChatGptStateSnapshot, selectors: readonly string[]): boolean {
  return Boolean(firstVisible(snapshot, selectors));
}

function textMatches(text: string, patterns: RegExp[]): RegExp | undefined {
  return patterns.find((pattern) => pattern.test(text));
}

export function classifyChatGptStateSnapshot(snapshot: ChatGptStateSnapshot): ChatGptStateDetails {
  const url = snapshot.url;
  const bodyText = snapshot.bodyText;
  const totpSelector = firstVisible(snapshot, CHATGPT_SELECTORS.totpInput);
  const emailVerification = /^https:\/\/auth\.openai\.com\/email-verification(?:[/?#]|$)/.test(url);

  const hardManualChallenge = hardManualChallengePatterns.find(({ reason, pattern }) =>
    !(reason === "email_verification" && emailVerification) && pattern.test(bodyText));
  if (hardManualChallenge) {
    return { state: "manual_action_required", url, reason: hardManualChallenge.reason };
  }
  if (emailVerification) return { state: "email_verification_step", url };

  const invalidCredentials = textMatches(bodyText, invalidCredentialPatterns);
  if (invalidCredentials) {
    return { state: "invalid_credentials", url, reason: invalidCredentials.source };
  }

  const invalidTotp = textMatches(bodyText, invalidTotpPatterns);
  if (invalidTotp) {
    return { state: "invalid_totp", url, selector: totpSelector, reason: invalidTotp.source };
  }

  const loginNegativeVisible = hasVisible(snapshot, CHATGPT_SELECTORS.loggedOutNegative);
  const profileSelector = firstVisible(snapshot, CHATGPT_SELECTORS.loggedInProfile);
  const promptSelector = firstVisible(snapshot, CHATGPT_SELECTORS.loggedInPrompt);
  if (url.startsWith("https://chatgpt.com") && profileSelector && promptSelector && !loginNegativeVisible) {
    return { state: "logged_in", url, selector: `${profileSelector} + ${promptSelector}` };
  }

  if (totpSelector) return { state: "totp_step", url, selector: totpSelector };

  const passwordSelector = firstVisible(snapshot, CHATGPT_SELECTORS.passwordInput);
  if (passwordSelector) return { state: "password_step", url, selector: passwordSelector };

  const emailSelector = firstVisible(snapshot, CHATGPT_SELECTORS.emailInput);
  if (emailSelector) return { state: "email_step", url, selector: emailSelector };

  const loggedOutSelector = firstVisible(snapshot, CHATGPT_SELECTORS.loggedOutHome);
  if (loggedOutSelector) return { state: "chatgpt_logged_out_home", url, selector: loggedOutSelector };

  const positiveSelector = firstVisible(snapshot, CHATGPT_SELECTORS.loggedInPositive);
  if (url.startsWith("https://chatgpt.com") && profileSelector && positiveSelector && !loginNegativeVisible) {
    return { state: "logged_in", url, selector: `${profileSelector} + ${positiveSelector}` };
  }

  if (alternateAuthMethodPattern.test(bodyText)) {
    return {
      state: "manual_action_required",
      url,
      reason: "alternate_auth_method_without_login_field"
    };
  }

  return { state: "unknown", url };
}

async function selectorIsVisible(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).evaluateAll((elements) => elements.some((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return Boolean(rect.width && rect.height)
      && style.visibility !== "hidden"
      && style.display !== "none";
  })).catch(() => false);
}

export async function detectChatGptStateDetails(page: Page): Promise<ChatGptStateDetails> {
  const visibleSelectors: string[] = [];
  for (const selector of allSelectors) {
    if (await selectorIsVisible(page, selector)) visibleSelectors.push(selector);
  }
  const bodyText = await page.locator("body").innerText({ timeout: 1000 }).catch(() => "");
  return classifyChatGptStateSnapshot({
    url: page.url(),
    bodyText,
    visibleSelectors
  });
}

export async function detectChatGptState(page: Page): Promise<ChatGptLoginState> {
  return (await detectChatGptStateDetails(page)).state;
}
