import { DEFAULT_PROXY_BATCH_SIZE } from "../core/autoCreateLimits.js";
import { DEFAULT_NOI_PROXY_SETTINGS, type NoiProxySettings } from "../core/types.js";

export { DEFAULT_NOI_PROXY_SETTINGS };
export const SEVEN_ELEVEN_CANDIDATE_COUNT = DEFAULT_PROXY_BATCH_SIZE;
export const SEVEN_ELEVEN_SESSION_MINUTES = 20;
export const SEVEN_ELEVEN_MAX_ROUNDS = 3;
export const SEVEN_ELEVEN_COUNTRY = "TH";

// Pure settings boundary; Electron safeStorage persistence belongs to the main process.
export function normalizeNoiProxySettings(input?: Partial<NoiProxySettings> | null): NoiProxySettings {
  const host = String(input?.host ?? DEFAULT_NOI_PROXY_SETTINGS.host).trim();
  const port = Number(input?.port ?? DEFAULT_NOI_PROXY_SETTINGS.port);
  if (!host || host.length > 253 || !/^[a-zA-Z0-9.-]+$/.test(host)
      || host.split(".").some(label => !label || label.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label))) {
    throw new Error("711Proxy host must be a hostname or IPv4 address without a URL, port or credentials.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("711Proxy port must be an integer between 1 and 65535.");
  }
  const username = String(input?.username ?? "").trim();
  if (username && !/^[a-zA-Z0-9_]+$/.test(username)) {
    throw new Error("711Proxy account must be the base username, without zone or session parameters.");
  }
  const password = typeof input?.password === "string" ? input.password : undefined;
  if (password && /[\r\n\0]/.test(password)) throw new Error("711Proxy password contains unsupported control characters.");
  return {
    provider: input?.provider === "cliproxy" ? "cliproxy" : "711proxy",
    host,
    port,
    username,
    ...(password === undefined ? {} : { password }),
    hasPassword: Boolean(password) || input?.hasPassword === true
  };
}

export function mergeNoiProxySettings(
  stored?: Partial<NoiProxySettings> | null,
  input?: Partial<NoiProxySettings> | null
): NoiProxySettings {
  const incomingPassword = input?.password;
  const keepPassword = incomingPassword === undefined || /^[*•]+$/.test(incomingPassword);
  const password = keepPassword ? stored?.password : incomingPassword;
  return normalizeNoiProxySettings({
    ...stored,
    ...input,
    password,
    hasPassword: Boolean(password)
  });
}

export function publicNoiProxySettings(input?: Partial<NoiProxySettings> | null): NoiProxySettings {
  const normalized = normalizeNoiProxySettings(input);
  const { password, ...publicSettings } = normalized;
  return { ...publicSettings, hasPassword: Boolean(password) };
}
