import { isPrivateNoiInvocation, startPrivateNoiService } from "./noiProofAdapter.mjs";
import { app, BrowserWindow, dialog } from "electron";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { setAutoWindowArrangeEnabled, stopAutoWindowArrange } from "../core/autoWindowArrangeRuntime.js";
import { shutdownPersistentChatGptBridge } from "../core/chatgptExtensionBridgeRuntime.js";
import { JobRunner } from "../core/jobRunner.js";
import { readSettings, registerIpc } from "./ipc.js";
import { isTrustedRendererUrl, normalizeTrustedRendererUrl } from "./electronSecurity.js";

import { ensureWindowsAppData } from "./windowsAppData.js";

const currentDirectory = dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | undefined;
let disposeIpc: (() => Promise<void>) | undefined;
let quitting = false;

const exitCodes = {
  READY: 61, SETTINGS: 62, ARRANGE: 63, WINDOW: 64, IPC: 67,
  LOAD: 76, PRELOAD: 77, RENDERER: 78, URL: 79, SHOW: 80
} as const;
type Stage = keyof typeof exitCodes;

// before-quit is synchronous. Fence repeat requests until the original
// shutdown has drained, or a stuck dependency reaches the outer deadline.
const shutdownDeadlineMs = 30_000;
let allowQuit = false;

function shutdown(exitCode?: number): void {
  if (quitting) return;
  quitting = true;
  const finish = () => {
    if (allowQuit) return;
    allowQuit = true;
    clearTimeout(timer);
    if (exitCode === undefined) app.quit();
    else app.exit(exitCode);
  };
  const timer = setTimeout(() => {
    console.warn("[OPERATOR_SHUTDOWN_TIMEOUT]");
    finish();
  }, shutdownDeadlineMs);
  const drain = async () => {
    try { stopAutoWindowArrange(); } catch { console.warn("[OPERATOR_ARRANGE_STOP_FAILED]"); }
    try { await disposeIpc?.(); } catch { console.warn("[OPERATOR_IPC_STOP_FAILED]"); }
    try { await shutdownPersistentChatGptBridge(); } catch { console.warn("[OPERATOR_BRIDGE_STOP_FAILED]"); }
  };
  void drain().then(finish, finish);
}

async function openWindow(initial: boolean): Promise<void> {
  let stage: Stage = "READY";
  let target: BrowserWindow | undefined;
  let finished = false;
  const fail = (step: Stage) => {
    if (finished || quitting) return;
    finished = true;
    const code = exitCodes[step];
    try {
      // Never expose raw startup errors, local paths, keys or settings.
      dialog.showErrorBox("GoLogin Operator", "Không thể khởi động ứng dụng. [START_" + code + "]");
    } catch { /* may fail before the dialog backend is ready */ }
    finally { shutdown(code); }
  };
  const preloadError = () => fail("PRELOAD");
  const rendererGone = () => fail("RENDERER");
  try {
    if (initial) {
      await app.whenReady();
      if (quitting) return;
      stage = "SETTINGS";
      ensureWindowsAppData(process.env, process.platform, () => app.getPath("appData"));
      const settings = await readSettings();
      if (quitting) return;
      stage = "ARRANGE";
      await setAutoWindowArrangeEnabled(settings.autoArrangeEnabled);
      if (quitting) return;
    }

    stage = "WINDOW";
    const rendererFile = join(currentDirectory, "../renderer/index.html");
    const devRenderer = !app.isPackaged && process.env.ELECTRON_RENDERER_URL;
    const rendererUrl = devRenderer
      ? normalizeTrustedRendererUrl(devRenderer)
      : pathToFileURL(rendererFile).href;
    const window = new BrowserWindow({
      width: 1480,
      height: 940,
      minWidth: 1180,
      minHeight: 720,
      show: false,
      backgroundColor: "#0a0d0c",
      title: "GoLogin Operator",
      webPreferences: {
        preload: join(currentDirectory, "../preload/preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    target = window;
    window.once("closed", () => { finished = true; });
    window.webContents.once("preload-error", preloadError);
    window.webContents.once("render-process-gone", rendererGone);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const guardNavigation = (event: { preventDefault(): void }, url: string) => {
      if (!isTrustedRendererUrl(url, rendererUrl)) event.preventDefault();
    };
    window.webContents.on("will-navigate", guardNavigation);
    window.webContents.on("will-redirect", guardNavigation);

    stage = "IPC";
    if (disposeIpc) await disposeIpc();
    if (quitting || finished) return;
    disposeIpc = undefined;
    disposeIpc = registerIpc(window, new JobRunner(true), rendererUrl);

    stage = "LOAD";
    if (devRenderer) await window.loadURL(rendererUrl);
    else await window.loadFile(rendererFile);
    if (finished || quitting || window.isDestroyed()) return;
    stage = "URL";
    if (!isTrustedRendererUrl(window.webContents.getURL(), rendererUrl)) return fail("URL");
    stage = "SHOW";
    // Use trusted, completed navigation instead of waiting indefinitely for
    // ready-to-show. This makes no claims about the signer or helper.
    window.show();
    mainWindow = window;
    if (initial) {
      app.on("activate", () => {
        if (!quitting && BrowserWindow.getAllWindows().length === 0) void openWindow(false);
      });
    }
  } catch {
    fail(stage);
  } finally {
    finished = true;
    if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
      target.webContents.removeListener("preload-error", preloadError);
      target.webContents.removeListener("render-process-gone", rendererGone);
    }
  }
}

if (isPrivateNoiInvocation()) {
  await startPrivateNoiService();
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", event => {
    if (allowQuit) return;
    event.preventDefault();
    shutdown();
  });
  void openWindow(true);
}
