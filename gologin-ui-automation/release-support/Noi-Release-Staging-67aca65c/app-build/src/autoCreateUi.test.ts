import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("Auto Create page and IPC expose explicit Start Pause Stop without automatic start", async () => {
  const [page, preload, ipc, app, sidebar] = await Promise.all([
    read("./desktop/renderer/pages/AutoCreate.tsx"), read("./desktop/preload.ts"), read("./desktop/ipc.ts"),
    read("./desktop/renderer/App.tsx"), read("./desktop/renderer/components/Sidebar.tsx")
  ]);
  assert.match(page, /Start Auto Create/);
  assert.match(page, />Pause</);
  assert.match(page, />Stop</);
  assert.match(page, /getAutoCreateStatus\(\)/);
  const effect = page.slice(page.indexOf("useEffect(() =>"), page.indexOf("const clearAccounts"));
  assert.doesNotMatch(effect, /startAutoCreate\(/);
  for (const channel of ["auto-create:start", "auto-create:pause", "auto-create:stop", "auto-create:status"]) {
    assert.match(preload, new RegExp(channel.replace(/[+]/g, "\\$&")));
    assert.match(ipc, new RegExp(channel.replace(/[+]/g, "\\$&")));
  }
  assert.match(app, /"auto-create": AutoCreate/);
  assert.match(sidebar, /page: "auto-create"/);
});

test("Auto Create UI exposes status without rendering secrets as table columns", async () => {
  const page = await read("./desktop/renderer/pages/AutoCreate.tsx");
  assert.match(page, /slot\.accountMasked/);
  assert.doesNotMatch(page, /slot\.(?:email|proxyEndpoint)\b/);
  assert.match(page, /accountsText: takeAccounts\(\)/);
  assert.match(page, /checked=\{false\} disabled/);
  assert.match(page, /<span>Proxy source<\/span>/);
  assert.match(page, /value="cliproxy">CliProxy · Top N/);
  assert.match(page, /value="trustsource">TrustSource/);
  assert.match(page, /value="trustsource_fallback">TrustSource → CliProxy fallback/);
  assert.doesNotMatch(page, /<th[^>]*>Password|<th[^>]*>TOTP|proxyPassword/i);
  assert.match(page, /\[-webkit-text-security:disc\]/);
});
