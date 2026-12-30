import test from "node:test";
import assert from "node:assert/strict";
import { latencyCurlArgs, parseCliproxyCandidates, rankCliproxy, type CliproxyProgress } from "./core/manualCliproxyLatency.js";

const settings = { region: "rand", quantity: 4, duration: 10, protocol: "socks5", runId: "test-run_1" };
test("whitelist pool: strictly public literal IPv4 + port, stable deduplication and limit", () => {
  const unsafe = ["localhost:99", "127.0.0.1:80", "169.254.169.254:80", "172.31.7.1:8", "192.168.1.1:80",
    "192.0.2.1:80", "198.18.1.1:80", "100.127.1.1:80", "224.0.0.1:82", "8.8.8.8:0", "8.8.8.8:65536",
    "http://8.8.8.8:80", "8.8.8.8:80/path", "8.8.8.8:80 --insecure", "<html>error</html>"];
  assert.deepEqual(parseCliproxyCandidates(unsafe.join("\r\n") + "\r\n8.8.8.8:0080\n8.8.8.8:80\n9.9.9.9:3128\n1.1.1.1:443\n", 2),
    ["8.8.8.8:80", "9.9.9.9:3128"]);
});
test("mock allocation: fixed whitelist endpoint and bounded parameters; rank successful measurements", async () => {
  const times = new Map<string, number | null>([["8.8.8.8:80", 142.2], ["9.9.9.9:99", null], ["1.1.1.1:81", 14.6]]);
  let calls = 0;
  const result = await rankCliproxy(settings, {
    fetch: async (input, init) => {
      calls++;
      const u = new URL(String(input));
      assert.equal(u.origin + u.pathname, "https://api.cliproxy.io/white/api");
      assert.deepEqual(Object.fromEntries(u.searchParams), {region:"Rand", num:"4", time:"10", format:"n", type:"txt"});
      assert.equal(init?.redirect, "error");
      return new Response("8.8.8.8:80\n9.9.9.9:99\n1.1.1.1:81\n8.8.8.8:80");
    },
    probe: async (address, protocol) => {
      assert.equal(protocol, "socks5");
      assert.ok(times.has(address));
      return times.get(address)!;
    }
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {requested:4, tested:3, failed:1,
    ranked:[{proxy:"1.1.1.1:81",ms:14.6},{proxy:"8.8.8.8:80",ms:142.2}]});
});
test("invalid request never allocates; API errors never echo the raw provider body", async () => {
  let called = false;
  for (const change of [{quantity:61},{region:"Rand&other=1"},{duration:0},{protocol:"file"},
    {runId:""},{runId:"x".repeat(65)},{runId:"abc\n123"},{runId:"abc\n"},{runId:42},{runId:undefined}]) {
    await assert.rejects(rankCliproxy({...settings,...change}, {fetch: async () => {called=true;return new Response();}}));
  }
  assert.equal(called, false);
  await assert.rejects(rankCliproxy(settings,{fetch:async()=>new Response("PRIVATE provider detail",{status:200})}),
    (err: Error) => err.message.includes("whitelist") && !err.message.includes("PRIVATE"));
  await assert.rejects(rankCliproxy(settings,{fetch:async()=>new Response("denied",{status:403})}),/whitelist/);
});
test("progress is local, correlated, and updates queued/running/ok/failed without mutating older snapshots", async () => {
  const snapshots: CliproxyProgress[] = [];
  const result = await rankCliproxy(settings, {
    fetch: async () => {
      assert.deepEqual(snapshots, [{runId:settings.runId, phase:"fetching", requested:4, total:0, completed:0, rows:[]}]);
      return new Response("PRIVATE provider data\n8.8.8.8:80\n1.1.1.1:81\n127.0.0.1:99\n9.9.9.9:99");
    },
    probe: async (proxy) => proxy === "9.9.9.9:99" ? null : proxy === "1.1.1.1:81" ? 14 : 104,
    onProgress: snapshot => snapshots.push(snapshot)
  });
  const initial = snapshots[1];
  assert.equal(initial.phase, "measuring");
  assert.equal(initial.total, 3);
  assert.equal(initial.completed, 0);
  assert.deepEqual(initial.rows.map(x => x.status), ["queued", "queued", "queued"]);
  assert.ok(snapshots.some(snapshot => snapshot.rows.some(row => row.status === "running")));
  assert.ok(snapshots.every(snapshot => snapshot.runId === settings.runId));
  assert.equal(JSON.stringify(snapshots).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(snapshots).includes("127.0.0.1:99"), false);
  assert.deepEqual(snapshots.map(snapshot => snapshot.completed), [0,0,0,0,0,1,2,3,3]);
  assert.deepEqual(snapshots.at(-1), {
    runId:settings.runId, phase:"done", requested:4, total:3, completed:3,
    rows:[{proxy:"8.8.8.8:80",status:"ok",ms:104},{proxy:"1.1.1.1:81",status:"ok",ms:14},
      {proxy:"9.9.9.9:99",status:"failed",ms:null}]
  });
  assert.deepEqual(result.ranked, [{proxy:"1.1.1.1:81",ms:14},{proxy:"8.8.8.8:80",ms:104}]);
});
test("renderer progress failures cannot break ranking; provider rejection still completes the snapshot", async () => {
  const rank = await rankCliproxy(settings, {
    fetch: async () => new Response("8.8.8.8:80"),
    probe: async () => 42,
    onProgress: () => { throw new Error("renderer detached"); }
  });
  assert.equal(rank.ranked[0].ms, 42);
  const snapshots: CliproxyProgress[] = [];
  await assert.rejects(rankCliproxy(settings, {
    fetch: async () => new Response("PRIVATE provider data", {status:403}),
    onProgress: snapshot => snapshots.push(snapshot)
  }), /whitelist/);
  assert.deepEqual(snapshots.map(snapshot => snapshot.phase), ["fetching","done"]);
  assert.equal(snapshots[1].total, 0);
  assert.equal(snapshots[1].completed, 0);
});
test("cURL uses a fixed TLS target, proxy-only path, no redirects, and explicit SOCKS remote DNS", () => {
  for (const [p, prefix] of [["socks5", "socks5h"],["http","http"]] as const) {
    const args = latencyCurlArgs("1.1.1.1:80", p);
    assert.equal(args[0], "--disable");
    assert.equal(args[args.indexOf("--proxy")+1], prefix + "://1.1.1.1:80");
    assert.equal(args[args.indexOf("--noproxy")+1], "");
    assert.equal(args[args.indexOf("--url")+1], "https://example.com/");
    assert.ok(!args.includes("--insecure") && !args.includes("--location"));
  }
});

test("canceled Nối request never allocates a Cliproxy pool", async () => {
  const stop = new AbortController();
  stop.abort();
  let calls = 0;
  await assert.rejects(rankCliproxy(settings, { signal: stop.signal,
    fetch: async () => { calls++; return new Response("1.1.1.1:80"); },
    probe: async () => { calls++; return 1; }
  }));
  assert.equal(calls, 0);
});

test("Nối uses only the whitelist pool even with a legacy provider field", async () => {
  for (const protocol of ["http", "socks5"] as const) {
    const urls: URL[] = [];
    const result = await rankCliproxy({ ...settings, region: "vn", protocol, quantity: 20,
      noiProxy: { provider: "711proxy", password: "stale-secret" } }, {
      fetch: async url => { urls.push(new URL(String(url))); return new Response("1.1.1.1:80"); },
      probe: async (host, scheme) => host === "1.1.1.1:80" && scheme === protocol ? 20 : null
    });
    assert.equal(urls.length, 1);
    assert.equal(urls[0].origin + urls[0].pathname, "https://api.cliproxy.io/white/api");
    assert.deepEqual(Object.fromEntries(urls[0].searchParams), {region:"VN",num:"20",time:"10",format:"n",type:"txt"});
    assert.deepEqual(result.ranked, [{ proxy: "1.1.1.1:80", ms: 20 }]);
    assert.equal(latencyCurlArgs("1.1.1.1:80", protocol).includes("--proxy-user"), false);
  }
});
