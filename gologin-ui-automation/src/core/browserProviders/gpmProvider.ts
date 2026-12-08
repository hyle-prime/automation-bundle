import type { GpmApiClient, GpmConnectionInfo, GpmStartOptions } from "../../gpm/apiClient.js";
import type { GpmProfile } from "../../gpm/schemas.js";
import type { ProfileRef, ProfileRuntimeHandle } from "./types.js";
import { syncChatGptExtensionToGpmLegacyProfile } from "../chatgptExtensionSyncService.js";

function numberFrom(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

export class GpmProvider {
  private readonly profilePaths = new Map<string, string>();
  constructor(
    readonly client: GpmApiClient,
    readonly instanceId: string,
    private readonly defaultStartOptions: Pick<GpmStartOptions, "helperExtensionPath" | "languageCode"> = {}
  ) {
    if (!instanceId.trim()) throw new Error("GPM instance ID is required.");
  }

  inspectConnection(signal?: AbortSignal): Promise<GpmConnectionInfo> { return this.client.inspectConnection(signal); }
  listProfiles(signal?: AbortSignal): Promise<GpmProfile[]> { return this.client.listProfiles(signal); }
  private rememberProfile(profile: GpmProfile): GpmProfile {
    if (typeof profile.profile_path === "string") this.profilePaths.set(profile.id, profile.profile_path);
    return profile;
  }
  async getProfile(id: string, signal?: AbortSignal): Promise<GpmProfile> { return this.rememberProfile(await this.client.getProfile(id, signal)); }
  async createProfile(body: Record<string, unknown>, signal?: AbortSignal): Promise<GpmProfile> { return this.rememberProfile(await this.client.createProfile(body, signal)); }
  async updateProfile(id: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<GpmProfile> {
    // Prepare the persisted helper before binding a nonce. Even an ambiguous
    // update response must leave manual reopen with the compatible helper.
    if (typeof body.startup_urls === "string") await this.prepareProfileHelper(id, this.defaultStartOptions, signal);
    return this.rememberProfile(await this.client.updateProfile(id, body, signal));
  }
  deleteProfile(id: string, signal?: AbortSignal): Promise<void> { return this.client.deleteProfile(id, signal); }
  stopProfile(id: string, signal?: AbortSignal): Promise<void> { return this.client.stopProfile(id, signal); }

  private async prepareProfileHelper(id: string, options: GpmStartOptions, signal?: AbortSignal): Promise<void> {
    if (this.client.apiVersion !== "v3" || !options.helperExtensionPath) return;
    if (!this.profilePaths.has(id)) await this.getProfile(id, signal);
    const profilePath = this.profilePaths.get(id);
    if (profilePath) await syncChatGptExtensionToGpmLegacyProfile({ profilePath, helperExtensionPath: options.helperExtensionPath });
    signal?.throwIfAborted();
  }

  async startProfile(profile: ProfileRef, signal?: AbortSignal, options?: GpmStartOptions): Promise<ProfileRuntimeHandle> {
    if (profile.provider !== "gpm" || profile.instanceId !== this.instanceId) throw new Error("GPM profile identity does not belong to this configured instance.");
    const startOptions = { ...this.defaultStartOptions, ...options };
    await this.prepareProfileHelper(profile.profileId, startOptions, signal);
    const runtime = await this.client.startProfile(profile.profileId, signal, startOptions);
    const info = runtime.addition_info ?? {};
    return {
      profile,
      websocketUrl: runtime.websocket_debugging_url,
      debuggingPort: runtime.remote_debugging_port,
      processId: numberFrom(info.process_id ?? info.pid),
      windowHandle: typeof (info.window_handle ?? info.hwnd) === "string"
        ? String(info.window_handle ?? info.hwnd)
        : numberFrom(info.window_handle ?? info.hwnd),
      openedByJob: false
    };
  }
}

export function gpmProviderInstanceId(apiVersion: "v1" | "v3", configuredInstanceId: string): string {
  return apiVersion === "v3" ? `legacy-v3:${configuredInstanceId}` : configuredInstanceId;
}
