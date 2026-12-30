import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateGpmLegacyExtensionPaths } from "./core/gpmExtensionPreflight.js";
import { runGpmQuickCreate } from "./core/gpmQuickCreateService.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";
import { createServer } from "node:http";

test("GPM extension preflight checks destination paths, permits packages and catches nested backups", async () => {
  const root = await mkdtemp(join(tmpdir(), "gpm-extension-paths-"));
  const source = join(root, "extension");
  const settingsPath = join(root, "setting.dat");
  try {
    await mkdir(source);
    await writeFile(join(source, "manifest.json"), JSON.stringify({ name: "fixture" }));
    await writeFile(join(source, "background.js"), "fixture");
    await writeFile(settingsPath, '\uFEFF' + JSON.stringify({ ProfileSavePath: join(root, "profiles"), DefaultExtensions: [source] }));
    await validateGpmLegacyExtensionPaths({ settingsPath });
    const backup = join(source, "backup", "a".repeat(70), "b".repeat(70));
    await mkdir(backup, { recursive: true });
    await writeFile(join(backup, "content.js"), "fixture");
    await assert.rejects(validateGpmLegacyExtensionPaths({ settingsPath }), /profile destination exceeds/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("GPM extension preflight respects cancellation and missing settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "gpm-extension-stop-"));
  try {
    const settingsPath = join(root, "setting.dat");
    await validateGpmLegacyExtensionPaths({ settingsPath });
    await writeFile(settingsPath, JSON.stringify({ ProfileSavePath: root, DefaultExtensions: [root] }));
    const controller = new AbortController();
    controller.abort(new Error("Stop"));
    await assert.rejects(validateGpmLegacyExtensionPaths({ settingsPath, signal: controller.signal }), /Stop/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("unsafe extension copy stops Create before any API call or existing-profile deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "gpm-preflight-create-"));
  const originalUserProfile = process.env.USERPROFILE;
  let calls = 0;
  const server = createServer((_req, res) => { calls++; res.end("{}"); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    process.env.USERPROFILE = root;
    const source = join(root, "extension");
    const settings = join(root, "Documents", "GPMLogin");
    await mkdir(settings, { recursive: true });
    await mkdir(join(source, "backup", "a".repeat(70), "b".repeat(70)), { recursive: true });
    await writeFile(join(source, "manifest.json"), JSON.stringify({ name: "fixture" }));
    await writeFile(join(settings, "setting.dat"), JSON.stringify({ ProfileSavePath: join(root, "profiles"), DefaultExtensions: [source] }));
    const port = (server.address() as { port: number }).port;
    await assert.rejects(runGpmQuickCreate(12, { ...DEFAULT_RUNTIME_SETTINGS, gpm: { ...DEFAULT_RUNTIME_SETTINGS.gpm, apiVersion: "v3", port, browserVersion: "142.0.7444.163" } }, { write: async () => {} } as never, undefined, { proxyMode: "direct" }), /profile destination exceeds/);
    assert.equal(calls, 0, "no stop/delete/create is dispatched before path validation");
  } finally {
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
