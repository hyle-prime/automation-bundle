import assert from "node:assert/strict";
import test from "node:test";
import { fetchTrustSourceCandidates, trustSourceRequestUrl } from "./trustSourceProxyService.js";

const api = "http://as.rotgbapi.trustsource.live:8089/gen?zone=custom&ptype=1&region=US&count=1&proto=http&stype=text&sessType=rotation";

test("TrustSource request is locked to the approved Thai sticky JSON endpoint", () => {
  const url = trustSourceRequestUrl(api, 30, "socks5");
  assert.equal(url.origin, "http://as.rotgbapi.trustsource.live:8089");
  assert.equal(url.pathname, "/gen");
  assert.equal(url.searchParams.get("zone"), "custom");
  assert.equal(url.searchParams.get("ptype"), "1");
  assert.equal(url.searchParams.get("region"), "TH");
  assert.equal(url.searchParams.get("count"), "30");
  assert.equal(url.searchParams.get("proto"), "socks5");
  assert.equal(url.searchParams.get("stype"), "json");
  assert.equal(url.searchParams.get("sessType"), "sticky");
  assert.equal(url.searchParams.get("sessTime"), "20");
  assert.equal(url.searchParams.get("sessAuto"), "1");
});

test("TrustSource parser deduplicates valid endpoints and labels their provider", async () => {
  let requested = "";
  const result = await fetchTrustSourceCandidates({ apiUrl: api, quantity: 30, protocol: "socks5",
    fetchImpl: (async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({ code: 200, success: "success", msg: "success", data: [
        { ip: "156.229.21.94", port: 10000 }, { ip: "156.229.21.94", port: 10000 },
        { ip: "999.1.1.1", port: 10000 }, { ip: "1.2.3.4", port: 70000 }
      ] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch });
  assert.match(requested, /region=TH/);
  assert.deepEqual(result, [{ endpoint: "156.229.21.94:10000", provider: "trustsource" }]);
});

for (const invalid of [
  "https://as.rotgbapi.trustsource.live:8089/gen?zone=custom&ptype=1",
  "http://example.test:8089/gen?zone=custom&ptype=1",
  "http://as.rotgbapi.trustsource.live:8089/change?zone=custom&ptype=1",
  "http://as.rotgbapi.trustsource.live:8089/gen?zone=other&ptype=1"
]) {
  test(`TrustSource rejects an unapproved endpoint: ${new URL(invalid).hostname}`, () => {
    assert.throws(() => trustSourceRequestUrl(invalid, 30, "socks5"), /not approved|plan parameters/);
  });
}
