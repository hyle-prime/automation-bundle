export type BrowserProvider = "gologin" | "gpm";

export interface ProfileRef {
  provider: BrowserProvider;
  instanceId: string;
  profileId: string;
  name: string;
}

export interface ProfileRuntimeHandle {
  profile: ProfileRef;
  websocketUrl?: string;
  debuggingPort?: number;
  processId?: number;
  windowHandle?: number | string;
  openedByJob: boolean;
}
