import type { Browser, Page } from "playwright";
import { connectToGoLogin } from "../gologin/cdp.js";
import { ensureDebuggableGoLogin, type LaunchResult } from "../gologin/launcher.js";
import type { RuntimeSettings } from "./types.js";

export interface AutomationSession {
  launch: LaunchResult;
  page: Page;
}

class SessionManager {
  private browser?: Browser;
  private page?: Page;
  private endpoint?: string;

  async get(settings: RuntimeSettings, signal?: AbortSignal): Promise<AutomationSession> {
    signal?.throwIfAborted();
    const launch = await ensureDebuggableGoLogin({
      appPath: settings.appPath,
      host: settings.debugHost,
      port: settings.debugPort,
      timeoutMs: settings.timeoutMs,
      restartIfNeeded: settings.restartIfNeeded
    });

    if (this.browser?.isConnected() && this.page && this.endpoint === launch.endpoint) {
      this.page.setDefaultTimeout(settings.timeoutMs);
      return { launch, page: this.page };
    }

    const connection = await connectToGoLogin(launch.endpoint, settings.timeoutMs, settings.retryCount, signal);
    this.browser = connection.browser;
    this.page = connection.page;
    this.endpoint = launch.endpoint;
    connection.browser.on("disconnected", () => {
      this.browser = undefined;
      this.page = undefined;
      this.endpoint = undefined;
    });
    return { launch, page: connection.page };
  }

  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    this.page = undefined;
    this.endpoint = undefined;
    await browser?.close().catch(() => undefined);
  }
}

export const sessionManager = new SessionManager();
