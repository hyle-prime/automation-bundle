import type { ChatGptLoginRequest, ChatGptLoginResult } from "./chatgptLoginTypes.js";

export interface ChatGptLoginContext {
  signal?: AbortSignal;
}

export const CHATGPT_LOGIN_TIMEOUTS = {
  startProfileTimeoutMs: 60_000,
  chatGptTabReadyTimeoutMs: 120_000,
  emailStepTimeoutMs: 60_000,
  passwordStepTimeoutMs: 60_000,
  totpStepTimeoutMs: 60_000,
  finalSuccessTimeoutMs: 120_000,
  pageRetryCount: 1,
  proxyRotateRetryCount: 1
} as const;

export async function loginChatGptForProfile(
  request: ChatGptLoginRequest,
  context: ChatGptLoginContext
): Promise<ChatGptLoginResult> {
  context.signal?.throwIfAborted();
  return {
    profile: request.profileName,
    username: request.account.username,
    status: "failed",
    state: "unknown",
    attempts: 0,
    proxyRotateUsed: false,
    message: "Direct ChatGPT profile-browser CDP login is disabled. Use the ChatGPT Login Helper extension bridge."
  };
}
