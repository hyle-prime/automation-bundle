import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCliproxyUrl,
  parseCliproxyResponse,
  redactCliproxyUrl,
  resolveCliproxyKey,
  resolveSafeCliproxyStartingPort
} from "./core/cliproxyService.js";

test("parses Cliproxy host-first plaintext response", () => {
  assert.deepEqual(parseCliproxyResponse("host.test:443:user:pass\n1.2.3.4:446:u:p", 2), [
    { host: "host.test", port: 443, username: "user", password: "pass" },
    { host: "1.2.3.4", port: 446, username: "u", password: "p" }
  ]);
});

test("parses Cliproxy JSON wrappers without accepting provider messages as proxies", () => {
  assert.deepEqual(parseCliproxyResponse(JSON.stringify({
    code: 0,
    data: { list: ["host.test:443:user:pass"] },
    msg: "success"
  }), 1), [
    { host: "host.test", port: 443, username: "user", password: "pass" }
  ]);
  assert.throws(
    () => parseCliproxyResponse('{"code":2,"data":{},"msg":"Account deactivated"}', 1),
    /Account deactivated/
  );
});

test("rejects malformed, empty, and insufficient Cliproxy allocations", () => {
  assert.throws(() => parseCliproxyResponse("", 1), /empty response/);
  assert.throws(() => parseCliproxyResponse("host:443:user", 1), /malformed/);
  assert.throws(
    () => parseCliproxyResponse("host.test:443:user:pass", 2),
    /returned 1 proxies/
  );
});

test("builds the current Cliproxy type-2 URL without state or city and redacts its key", () => {
  const url = buildCliproxyUrl({
    key: "clip-secret-key",
    country: "us",
    port: 443,
    num: 3
  });
  assert.equal(url.origin, "https://webipapi.cliproxy.com");
  assert.equal(url.pathname, "/api/getIpInfo");
  assert.equal(url.searchParams.get("country"), "US");
  assert.equal(url.searchParams.get("type"), "2");
  assert.equal(url.searchParams.get("num"), "3");
  assert.equal(url.searchParams.has("state"), false);
  assert.equal(url.searchParams.has("city"), false);
  assert.doesNotMatch(redactCliproxyUrl(url.toString()), /clip-secret-key/);
});

test("enforces Cliproxy dashboard quantity and safe port limits", () => {
  assert.equal(resolveSafeCliproxyStartingPort(443, 1), 443);
  assert.equal(resolveSafeCliproxyStartingPort(443, 2), 443);
  assert.equal(resolveSafeCliproxyStartingPort(443, 3), 446);
  assert.equal(resolveSafeCliproxyStartingPort(445, 1), 446);
  assert.throws(() => resolveSafeCliproxyStartingPort(443, 201), /1 to 200/);
  assert.throws(() => resolveSafeCliproxyStartingPort(2999, 3), /exceeds 3000/);
  assert.throws(() => resolveSafeCliproxyStartingPort(442, 1), /443 to 3000/);
  assert.throws(() => resolveSafeCliproxyStartingPort(3001, 1), /443 to 3000/);
});

test("Cliproxy key uses only CLIPROXY_KEY and never consumes a raw NovProxy key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cliproxy-key-"));
  const original = process.env.CLIPROXY_KEY;
  delete process.env.CLIPROXY_KEY;
  try {
    await writeFile(join(directory, ".env.local"), "raw-novproxy-key\n", "utf8");
    assert.deepEqual(await resolveCliproxyKey({}, directory), { source: "none" });

    await writeFile(join(directory, ".env.local"), "NOVPROXY_KEY=nov-key\nCLIPROXY_KEY='clip-key'\n", "utf8");
    assert.deepEqual(await resolveCliproxyKey({}, directory), { key: "clip-key", source: "env" });

    process.env.CLIPROXY_KEY = "process-clip-key";
    assert.deepEqual(await resolveCliproxyKey({ apiKey: "settings-key" }, directory), {
      key: "process-clip-key",
      source: "env"
    });
  } finally {
    if (original === undefined) delete process.env.CLIPROXY_KEY;
    else process.env.CLIPROXY_KEY = original;
    await rm(directory, { recursive: true, force: true });
  }
});
