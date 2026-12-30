import test from "node:test";
import assert from "node:assert/strict";
import { rankCliproxy } from "./core/manualCliproxyLatency.js";
import { parsePastedProxyLines } from "./core/pastedProxyParser.js";
import { formatCliproxyTopNExport } from "./core/cliproxyTopNExport.js";

const fast = "1.1.1.1:3181", slow = "8.8.8.8:3180";
const ordinary = `http://${slow}:example-slow:fake-B\r\nhttp://${fast}:example-fast:fake-A`;

test("mock ranking to real paste importer: display order, scheme and credentials survive a reversed source list", async () => {
  // Neither hook performs a request. Use literal IPs because production validation rejects reserved test ranges.
  const result = await rankCliproxy({ region: "Rand", quantity: 2, duration: 10, protocol: "http", runId: "fixture_export" }, {
    fetch: async () => new Response([slow, fast].join("\n")),
    probe: async endpoint => endpoint === fast ? 7 : 19
  });
  const endpoints = result.ranked.map(x => x.proxy);
  assert.deepEqual(endpoints, [fast, slow]);
  assert.throws(() => parsePastedProxyLines(endpoints.join("\r\n")), /Proxy line 1 must use/);
  const exported = formatCliproxyTopNExport(endpoints, "http", ordinary);
  assert.ok(exported.ok);
  assert.deepEqual(exported.text.split(/\r?\n/), [`http://${fast}:example-fast:fake-A`, `http://${slow}:example-slow:fake-B`]);
  assert.deepEqual(parsePastedProxyLines(exported.text).map(x => [x.type, x.host, x.port, x.username, x.password, x.label]), [
    ["http", "1.1.1.1", 3181, "example-fast", "fake-A", undefined],
    ["http", "8.8.8.8", 3180, "example-slow", "fake-B", undefined]
  ]);
  const one = formatCliproxyTopNExport(endpoints.slice(0,1), "http", ordinary);
  assert.ok(one.ok);
  assert.deepEqual(one.text.split(/\r?\n/), [`http://${fast}:example-fast:fake-A`]);
});

test("unprefixed supplied credentials bind to the elected protocol, including HTTP rather than default SOCKS5", () => {
  for (const protocol of ["http", "socks5"] as const) {
    const exported = formatCliproxyTopNExport([fast], protocol, fast + ":fixture:fake-value");
    assert.ok(exported.ok);
    assert.equal(exported.text, protocol + "://" + fast + ":fixture:fake-value");
    assert.equal(parsePastedProxyLines(exported.text)[0]?.type, protocol);
  }
});

test("missing, wrong-port, wrong-protocol or conflicting credentials fail closed without revealing them", () => {
  for (const input of ["", fast + ":fixture:fake-secret", slow.replace("3180", "8000") + ":fixture:fake-secret",
    "socks5://" + slow + ":fixture:fake-secret", "http://" + slow + ":fixture:fake-secret\nhttp://" + slow + ":other:fake-secret-2",
    "not-a-proxy-line"]) {
    const exported = formatCliproxyTopNExport([slow], "http", input);
    assert.equal(exported.ok, false);
    assert.equal("text" in exported, false);
    assert.ok(!JSON.stringify(exported).includes("fake-secret"));
  }
});

test("a partial match must not be copied as if it were the complete Top N", () => {
  const result = formatCliproxyTopNExport([fast, slow], "http", "http://" + fast + ":fixture:fake-A");
  assert.equal(result.ok, false);
  assert.equal("text" in result, false);
});
test("identical duplicates deduplicate; same endpoint for a different protocol cannot shadow a valid match", () => {
  const v = "http://" + fast + ":fixture:fake-A";
  const other = "socks5://" + fast + ":fixture:fake-B";
  for (const input of [v + "\n" + v, other + "\n" + v]) {
    const out = formatCliproxyTopNExport([fast], "http", input);
    assert.ok(out.ok);
    assert.equal(out.text, v);
  }
});
test("ambiguous extra fields fail instead of silently clipping a credential into a label", () => {
  for (const suffix of [":tail", ":"]) {
    const exported = formatCliproxyTopNExport([fast], "http", "http://" + fast + ":fixture:fake-A" + suffix);
    assert.equal(exported.ok, false);
    assert.equal("text" in exported, false);
  }
});