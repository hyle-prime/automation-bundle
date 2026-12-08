import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: resolve("src/desktop/main.ts"),
        output: {
          entryFileNames: "main.js"
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: resolve("src/desktop/preload.ts"),
        output: {
          format: "cjs",
          entryFileNames: "preload.cjs"
        }
      }
    }
  },
  renderer: {
    root: resolve("src/desktop/renderer"),
    base: "./",
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        input: resolve("src/desktop/renderer/index.html")
      }
    },
    resolve: {
      alias: {
        "@": resolve("src/desktop/renderer"),
        "@core": resolve("src/core")
      }
    }
  }
});
