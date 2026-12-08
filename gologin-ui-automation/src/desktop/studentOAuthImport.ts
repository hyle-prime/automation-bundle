import type { GmailOAuthCredentials } from "../core/studentGmail.js";

// Parse only Google's downloaded Desktop application format. Never include
// JSON parse errors or rejected field contents in an exception or log.
export function parseGoogleDesktopOAuthJson(contents: string): GmailOAuthCredentials {
  const invalid = () => new Error("Cần file JSON OAuth client loại Desktop app tải từ Google Cloud.");
  if (Buffer.byteLength(contents, "utf8") > 65_536) throw invalid();
  let value: unknown;
  try { value = JSON.parse(contents.replace(/^\uFEFF/, "")); } catch { throw invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value) || "web" in value) throw invalid();
  const installed = (value as Record<string, unknown>).installed;
  if (!installed || typeof installed !== "object" || Array.isArray(installed)) throw invalid();
  const item = installed as Record<string, unknown>;
  if (typeof item.client_id !== "string" || !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(item.client_id)
    || typeof item.client_secret !== "string" || !item.client_secret.trim() || item.client_secret.length > 2048
    || typeof item.project_id !== "string" || !item.project_id.trim()
    || !["https://accounts.google.com/o/oauth2/auth", "https://accounts.google.com/o/oauth2/v2/auth"].includes(String(item.auth_uri))
    || item.token_uri !== "https://oauth2.googleapis.com/token"
    || item.auth_provider_x509_cert_url !== "https://www.googleapis.com/oauth2/v1/certs"
    || !Array.isArray(item.redirect_uris) || item.redirect_uris.length === 0) throw invalid();
  for (const uri of item.redirect_uris) {
    if (typeof uri !== "string") throw invalid();
    try {
      const url = new URL(uri);
      if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw invalid();
    } catch { throw invalid(); }
  }
  return { clientId: item.client_id, clientSecret: item.client_secret };
}
