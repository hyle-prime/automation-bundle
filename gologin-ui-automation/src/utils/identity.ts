const EMAIL = /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi;

export function maskEmail(value: string): string {
  return value.replace(EMAIL, (_match, first: string, domain: string) => `${first}***@${domain}`);
}
