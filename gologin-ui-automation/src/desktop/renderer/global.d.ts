import type { DesktopApi } from "../preload.js";

declare global {
  interface Window {
    gologin: DesktopApi;
  }
}

export {};
