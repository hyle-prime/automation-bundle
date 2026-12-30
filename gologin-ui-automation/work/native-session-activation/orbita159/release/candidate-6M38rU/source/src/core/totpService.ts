import * as OTPAuth from "otpauth";

export function generateTotpCode(secret: string, timestamp = Date.now()): string {
  const totp = new OTPAuth.TOTP({
    issuer: "OpenAI",
    label: "ChatGPT",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret.replace(/\s+/g, "").toUpperCase())
  });
  return totp.generate({ timestamp });
}
