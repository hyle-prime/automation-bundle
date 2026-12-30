import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { chromium, type BrowserContext } from "playwright";

test("installed Helper upgrade refreshes imported worker on the same profile and preserves storage", async () => {
  const source = resolve("extensions/chatgpt-login-helper");
  const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
  const previousEntry = "noi-autoconnect-20261217-r2.js";
  const currentEntry = manifest.background.service_worker as string;
  assert.equal(currentEntry, "noi-free-worker.js");
  assert.notEqual(currentEntry, previousEntry);
  for (const guard of ["noi-free-worker.js", "noi-proxy-worker-api.js"]) {
    assert.ok((await readFile(join(source, guard), "utf8")).includes("'" + currentEntry + "'"));
  }
  const browserRoot = join(process.env.LOCALAPPDATA || tmpdir(), "ms-playwright");
  const installed = process.env.GLA_CANARY_EXTENSION_CHROMIUM ? undefined : (await readdir(browserRoot).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter(name => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
    .map(name => join(browserRoot, name, "chrome-win64", "chrome.exe")).find(existsSync);
  const executablePath = process.env.GLA_CANARY_EXTENSION_CHROMIUM || installed || chromium.executablePath();
  assert.ok(existsSync(executablePath));
  const scratch = await mkdtemp(join(tmpdir(), "gla-worker-cache-refresh-"));
  const extension = join(scratch, "extension"), profile = join(scratch, "profile");
  let context: BrowserContext | undefined;
  try {
    await mkdir(extension);
    // Keep the production import chain. Native/Noi integrations and the business
    // worker are inert fixtures, with no real account or native connection.
    for (const name of [previousEntry, currentEntry, "service_worker_20261216_account_binding.js"]) {
      await writeFile(join(extension, name), await readFile(join(source, name)));
    }
    for (const name of ["native_bridge_client.js", "noi-bootstrap-worker.js", "noi-proxy-worker-api.js", "noi-auto-offer-rotation.js"]) {
      await writeFile(join(extension, name), "// Inert integration fixture.\n");
    }
    const oldManifest = { manifest_version: 3, name: "Isolated Helper cache regression", version: "0.1.211",
      permissions: ["storage"], background: { service_worker: previousEntry } };
    await writeFile(join(extension, "manifest.json"), JSON.stringify(oldManifest));
    await writeFile(join(extension, "service_worker.js"), 'globalThis.fixtureBuild="before";');
    const options = { executablePath, headless: true,
      args: ["--disable-background-networking", "--disable-extensions-except=" + extension, "--load-extension=" + extension] };
    context = await chromium.launchPersistentContext(profile, options);
    const oldWorker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
    assert.equal(await oldWorker.evaluate("globalThis.fixtureBuild"), "before");
    const identity = new URL(oldWorker.url()).host;
    await oldWorker.evaluate("chrome.storage.local.set({fixtureState:'preserved'})");
    await context.close(); context = undefined;

    await writeFile(join(extension, "service_worker.js"), 'globalThis.fixtureBuild="after";');
    await writeFile(join(extension, "manifest.json"), JSON.stringify({
      ...oldManifest, version: manifest.version, background: { service_worker: currentEntry }
    }));
    context = await chromium.launchPersistentContext(profile, options);
    const newWorker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
    assert.equal(new URL(newWorker.url()).host, identity);
    assert.equal(new URL(newWorker.url()).pathname, "/" + currentEntry);
    assert.equal(await newWorker.evaluate("globalThis.fixtureBuild"), "after");
    assert.equal(await newWorker.evaluate("(async()=> (await chrome.storage.local.get('fixtureState')).fixtureState)()"), "preserved");
  } finally {
    await context?.close();
    assert.ok((await realpath(scratch)).startsWith((await realpath(tmpdir())) + sep));
    await rm(scratch, { recursive: true, force: true });
  }
});
