import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { externalizeDepsPlugin } from "electron-vite";
import { build, type InlineConfig } from "vite";

const projectRoot = resolve(import.meta.dirname, "..");

async function buildTarget(config: InlineConfig): Promise<void> {
  await build({
    configFile: false,
    publicDir: false,
    ...config
  });
}

await buildTarget({
  root: projectRoot,
  plugins: [externalizeDepsPlugin()],
  build: {
    outDir: resolve(projectRoot, "out/main"),
    emptyOutDir: true,
    target: "node20",
    ssr: resolve(projectRoot, "src/desktop/main.ts"),
    rollupOptions: {
      output: {
        format: "es",
        entryFileNames: "main.js"
      }
    }
  }
});

await buildTarget({
  root: projectRoot,
  plugins: [externalizeDepsPlugin()],
  build: {
    outDir: resolve(projectRoot, "out/preload"),
    emptyOutDir: true,
    target: "node20",
    ssr: resolve(projectRoot, "src/desktop/preload.ts"),
    rollupOptions: {
      output: {
        format: "cjs",
        entryFileNames: "preload.cjs"
      }
    }
  }
});

await buildTarget({
  root: resolve(projectRoot, "src/desktop/renderer"),
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: resolve(projectRoot, "out/renderer"),
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(projectRoot, "src/desktop/renderer/index.html")
    }
  },
  resolve: {
    alias: {
      "@": resolve(projectRoot, "src/desktop/renderer"),
      "@core": resolve(projectRoot, "src/core")
    }
  }
});
