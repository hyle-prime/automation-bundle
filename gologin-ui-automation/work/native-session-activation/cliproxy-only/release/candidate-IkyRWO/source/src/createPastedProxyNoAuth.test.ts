import test from "node:test";
import assert from "node:assert/strict";
import { parseCreatePastedProxyLines, parsePastedProxyLines, maskPastedProxy, toProxyConfig } from "./core/pastedProxyParser.js";
import { formatCliproxyTopNExport } from "./core/cliproxyTopNExport.js";

import { prepareQuickCreateProfiles } from "./core/quickCreateService.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";

const host = "198.51.100.8";

test("plain host:port and supported explicit protocols do not create proxy credentials", () => {
  const lines = [`${host}:1080`, ...["http", "https", "socks4", "socks5"].map(type => `${type}://${host}:8080`)];
  const parsed = parseCreatePastedProxyLines(lines.join("\r\n"));
  assert.equal(parsed.length, lines.length);
  for (const [index, type] of ["socks5", "http", "https", "socks4", "socks5"].entries()) {
    const proxy = parsed[index]!;
    const port = index === 0 ? 1080 : 8080;
    assert.equal(proxy.type, type);
    assert.equal(proxy.host, host);
    assert.equal(proxy.port, port);
    assert.equal(proxy.lineNumber, index + 1);
    assert.equal(proxy.username, undefined);
    assert.equal(proxy.password, undefined);
    assert.equal(Object.hasOwn(proxy, "username"), false);
    assert.equal(Object.hasOwn(proxy, "password"), false);
    assert.deepEqual(toProxyConfig(proxy), { type, host, port });
    assert.equal(maskPastedProxy(proxy), `${type}://${host}:${port}`);
  }
});

test("the importer accepts mixed formats and keeps existing authenticated semantics and order", () => {
  const lines = [
    "# synthetic header",
    "",
    `${host}:1080`,
    "https://other.example.test:8443:fake-u:fake-p:note:detail",
    "socks5://fake-u2:fake-p2@auth.example.test:8787:label",
    "default.example.test:10000:fake-u3:fake-p3"
  ];
  const proxies = parseCreatePastedProxyLines(lines.join("\n"));
  assert.deepEqual(proxies.map(proxy => [proxy.type, proxy.host, proxy.port, proxy.username, proxy.password, proxy.label, proxy.lineNumber]), [
    ["socks5", host, 1080, undefined, undefined, undefined, 3],
    ["https", "other.example.test", 8443, "fake-u", "fake-p", "note:detail", 4],
    ["socks5", "auth.example.test", 8787, "fake-u2", "fake-p2", "label", 5],
    ["socks5", "default.example.test", 10000, "fake-u3", "fake-p3", undefined, 6]
  ]);
  const masked = proxies.map(proxy => maskPastedProxy(proxy)).join("\n");
  assert.ok(!masked.includes("fake-u"));
  assert.ok(!masked.includes("fake-p"));
});

test("invalid port, empty host and partial credentials still fail", () => {
  for (const line of [
    `${host}:0`, `${host}:65536`, `${host}:abc`, `${host}:8.5`, `${host}:0x50`, `${host}:1e3`, `${host}:`, ":1080", `fake-u@${host}:1080`, `${host}:1080:fake-u`,
    `${host}:1080:fake-u:`, `${host}:1080::fake-p`, `ftp://${host}:1080`
  ]) {
    assert.throws(() => parseCreatePastedProxyLines(`# fixture\n${line}`), /Proxy line 2|Unsupported proxy protocol/);
  }
});

test("Top N authenticated clipboard export still refuses credential-free entries", () => {
  for (const line of [`${host}:1080`, `http://${host}:1080`]) {
    assert.throws(() => parsePastedProxyLines(line), /Proxy line 1 must use/);
    const result = formatCliproxyTopNExport([`${host}:1080`], "http", line);
    assert.equal(result.ok, false);
    assert.equal("text" in result, false);
  }
});
test("normal Create preparation opts in while unmodified other callers remain strict", async () => {
  const pastedProxyText = `${host}:1080\nhttp://auth.example.test:8844:fake-u:fake-p`;
  const input = { proxyMode: "pasted" as const, pastedProxyText };
  await assert.rejects(() => prepareQuickCreateProfiles([], 2, DEFAULT_RUNTIME_SETTINGS, input), /Proxy line 1 must use/);
  const prepared = await prepareQuickCreateProfiles([], 2, DEFAULT_RUNTIME_SETTINGS, input, undefined, {
    allowUnauthenticatedPastedProxies: true
  });
  assert.equal(prepared.proxySource, "pasted");
  assert.deepEqual(prepared.profiles.map(p => JSON.parse(JSON.stringify(p.proxy))), [
    { type: "socks5", host, port: 1080 },
    { type: "http", host: "auth.example.test", port: 8844, username: "fake-u", password: "fake-p" }
  ]);
  assert.deepEqual(prepared.proxyPreviews, [`socks5://${host}:1080`, "http://auth.example.test:8844:***:***"]);
});