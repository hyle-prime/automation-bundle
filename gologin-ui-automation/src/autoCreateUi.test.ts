import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path: string) => readFile(new URL(path, new URL("../src/", import.meta.url)), "utf8");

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
  assert.match(page, /submitAutoCreateInput\(/);
  assert.match(page, /checked=\{false\} disabled/);
  assert.match(page, /<dt>Proxy<\/dt><dd>\{previousProxySource \? "Cấu hình lượt trước" : "Nối"\} · SOCKS5<\/dd>/);
  assert.match(page, /proxySource: "noi"/);
  assert.doesNotMatch(page, /<option[^>]*value="(?:cliproxy|trustsource)"/);
  assert.doesNotMatch(page, /value="cliproxy">CliProxy · Top N/);
  assert.doesNotMatch(page, /value="trustsource">TrustSource/);
  assert.doesNotMatch(page, /<th[^>]*>Password|<th[^>]*>TOTP|proxyPassword/i);
  assert.match(page, /\[-webkit-text-security:disc\]/);
});

test("BUG-028 owner review is visible even with earlier login evidence", async () => {
  const page = await read("./desktop/renderer/pages/AutoCreate.tsx");
  const index = page.indexOf('slot.reviewReason === "success_owner_unconfirmed"');
  assert.ok(index >= 0 && index < page.indexOf("slot.evidence ?"));
  assert.match(page.slice(index, index + 310), /Review this profile/);
});
