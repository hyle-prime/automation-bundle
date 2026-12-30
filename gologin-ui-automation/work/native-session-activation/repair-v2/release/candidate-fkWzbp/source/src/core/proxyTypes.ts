export interface ProxyCredential {
  host: string;
  port: number;
  username: string;
  password: string;
}

export type ApiProxyProvider = "novproxy" | "cliproxy";
export type ProfileProxyProvider = ApiProxyProvider | "pasted";

export function formatProxyCredential(proxy: ProxyCredential): string {
  return `${proxy.host}:${proxy.port}:${proxy.username}:${proxy.password}`;
}
