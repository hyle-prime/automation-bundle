import { app, BrowserWindow } from "electron";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { setAutoWindowArrangeEnabled, stopAutoWindowArrange } from "../core/autoWindowArrangeRuntime.js";
import { shutdownPersistentChatGptBridge } from "../core/chatgptExtensionBridgeRuntime.js";
import { JobRunner } from "../core/jobRunner.js";
import { readSettings, registerIpc } from "./ipc.js";
import { isTrustedRendererUrl, normalizeTrustedRendererUrl } from "./electronSecurity.js";

const currentDirectory = dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | undefined;
let disposeIpc: (() => void) | undefined;

function createWindow(): BrowserWindow {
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

  window.once("ready-to-show", () => window.show());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const guardNavigation = (event: { preventDefault(): void }, url: string) => {
    if (!isTrustedRendererUrl(url, rendererUrl)) event.preventDefault();
  };
  window.webContents.on("will-navigate", guardNavigation);
  window.webContents.on("will-redirect", guardNavigation);

  disposeIpc?.();
  disposeIpc = registerIpc(window, new JobRunner(true), rendererUrl);
  if (devRenderer) {
    void window.loadURL(rendererUrl);
  } else {
    void window.loadFile(rendererFile);
  }
  return window;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    const settings = await readSettings();
    await setAutoWindowArrangeEnabled(settings.autoArrangeEnabled);
    mainWindow = createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    stopAutoWindowArrange();
    disposeIpc?.();
    void shutdownPersistentChatGptBridge().catch(() => undefined);
  });
}
