import assert from "node:assert/strict";
import test from "node:test";
import { rankSevenEleven, THAI_PROVINCES, type SevenElevenProxyProgress, type SevenElevenProxySettings } from "./sevenElevenProxyService.js";
import type { ProxyProbeAuth } from "./manualCliproxyLatency.js";

const settings: SevenElevenProxySettings = {
  host: "gateway.example.test", port: 10000, username: "syntheticAccount", password: "syntheticPassword"
};
function sequentialSessions() { let next = 0; return () => String(++next); }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("711 catalog contains the exact 77 provider province identifiers", () => {
  assert.equal(THAI_PROVINCES.length, 77);
  assert.equal(new Set(THAI_PROVINCES).size, 77);
  assert.ok(Object.isFrozen(THAI_PROVINCES));
  assert.ok(THAI_PROVINCES.includes("KrungThepMahaNakhon"));
  assert.ok(THAI_PROVINCES.includes("Phangnga"));
  assert.ok(THAI_PROVINCES.includes("SiSaKet"));
  assert.ok(THAI_PROVINCES.every(value => /^[A-Za-z]+$/.test(value)));
});

test("711 ranks 20 separate 20-minute sessions from one province and returns measured winner auth", async () => {
  const seen: ProxyProbeAuth[] = [];
  const progress: SevenElevenProxyProgress[] = [];
  let active = 0;
  let peak = 0;
  const result = await rankSevenEleven(settings, {
    randomInt: max => { assert.equal(max, 77); return THAI_PROVINCES.indexOf("UdonThani"); },
    sessionId: sequentialSessions(),
    probe: async (endpoint, protocol, signal, auth) => {
      assert.equal(endpoint, "gateway.example.test:10000");
      assert.equal(protocol, "http");
      assert.equal(signal, undefined);
      assert.ok(auth);
      seen.push({ ...auth });
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      const session = Number(/-session-(\d+)-/.exec(auth.username)![1]);
      return session === 19 ? 0 : session + 10;
    },
    onProgress: snapshot => progress.push(snapshot)
  });
  assert.equal(seen.length, 20);
  assert.equal(new Set(seen.map(auth => auth.username)).size, 20);
  assert.equal(peak, 6);
  assert.ok(seen.every(auth => /^syntheticAccount-zone-custom-region-TH-st-UdonThani-session-\d+-sessTime-20$/.test(auth.username)));
  assert.deepEqual(result.ranked[0], { proxy: "gateway.example.test:10000", ms: 0, auth: seen[18] });
  assert.equal(result.requested, 20);
  assert.equal(result.tested, 20);
  assert.equal(result.failed, 0);
  assert.equal(result.provider, "711proxy");
  assert.equal(result.country, "TH");
  assert.equal(result.province, "UdonThani");
  assert.equal(result.protocol, "http");
  assert.deepEqual(progress[0], { round: 1, province: "UdonThani", total: 20, completed: 0 });
  assert.equal(progress.at(-1)?.completed, 20);
  assert.equal(JSON.stringify(progress).includes(settings.username), false);
  assert.equal(JSON.stringify(progress).includes(settings.password!), false);
  assert.equal(progress[0].completed, 0);
});

test("711 changes province only after all candidates fail and stops on first successful round", async () => {
  const provinces: string[] = [];
  const sessions = new Set<string>();
  const choices: number[] = [];
  let calls = 0;
  const result = await rankSevenEleven(settings, {
    randomInt: max => { choices.push(max); return 0; }, sessionId: sequentialSessions(),
    probe: async (_endpoint, _protocol, _signal, auth) => {
      calls += 1;
      const [, province, session] = /-st-([A-Za-z]+)-session-([A-Za-z0-9]+)-/.exec(auth!.username)!;
      provinces.push(province);
      assert.equal(sessions.has(session), false);
      sessions.add(session);
      return calls === 33 ? 42 : null;
    }
  });
  assert.equal(calls, 40);
  assert.deepEqual(choices, [77, 76]);
  assert.deepEqual([...new Set(provinces)], ["AmnatCharoen", "AngThong"]);
  assert.equal(result.province, "AngThong");
  assert.equal(result.tested, 40);
  assert.equal(result.failed, 39);
  assert.equal(result.ranked.length, 1);
  assert.match(result.ranked[0].auth!.username, /-session-33-sessTime-20$/);
});

test("711 exhausts exactly three different provinces, 60 probes, without unbounded retry", async () => {
  let probes = 0;
  const choices: number[] = [];
  const result = await rankSevenEleven(settings, {
    randomInt: max => { choices.push(max); return 0; }, sessionId: sequentialSessions(),
    probe: async () => { probes += 1; return null; }
  });
  assert.deepEqual(choices, [77, 76, 75]);
  assert.equal(probes, 60);
  assert.equal(result.tested, 60);
  assert.equal(result.failed, 60);
  assert.deepEqual(result.ranked, []);
  assert.equal(result.province, "BuengKan");
});

test("711 rejects NaN, infinity and negative timings but accepts zero", async () => {
  const results = [NaN, Infinity, -1, 0, 11, null];
  let probes = 0;
  const result = await rankSevenEleven(settings, {
    randomInt: () => 0, sessionId: sequentialSessions(),
    probe: async () => results[probes++ % results.length]
  });
  assert.equal(result.ranked.length, 6);
  assert.equal(result.failed, 14);
  assert.equal(result.ranked[0].ms, 0);
  assert.equal(result.ranked.at(-1)?.ms, 11);
});

test("711 invalid settings fail before any probe and never echo input secrets", async () => {
  let probes = 0;
  for (const change of [
    { host: "https://gateway.example.test" }, { host: "gateway.example.test/path" }, { host: "gateway.example.test\n" },
    { host: "user:secret@gateway.example.test" }, { host: "" }, { host: "999.1.1.1" },
    { port: 0 }, { port: 65536 }, { port: 3.5 }, { port: NaN },
    { username: "" }, { username: "account-zone-custom" }, { username: "account\n" },
    { password: undefined }, { password: "" }, { password: "privateCanary\r\n" }, { password: "x".repeat(513) }
  ]) {
    await assert.rejects(rankSevenEleven({ ...settings, ...change }, { probe: async () => { probes += 1; return 1; } }),
      (error: Error) => /711Proxy/.test(error.message) && !error.message.includes("privateCanary")
        && !error.message.includes(settings.password!) && !error.message.includes(settings.username));
  }
  assert.equal(probes, 0);
});

test("711 pre-aborted acquisition performs no random selection or probe", async () => {
  const controller = new AbortController();
  controller.abort(new Error("test-cancelled"));
  await assert.rejects(rankSevenEleven(settings, {
    signal: controller.signal,
    randomInt: () => { assert.fail("province selected after abort"); },
    probe: async () => { assert.fail("probe after abort"); }
  }), /test-cancelled/);
});

test("711 abort during probes drains the six workers and cannot return late success", async () => {
  const controller = new AbortController();
  const waiting = Array.from({ length: 6 }, () => deferred<number | null>());
  let probes = 0;
  let settled = false;
  const selection = rankSevenEleven(settings, {
    signal: controller.signal, randomInt: () => 0, sessionId: sequentialSessions(),
    probe: async (_endpoint, _protocol, signal) => {
      assert.equal(signal, controller.signal);
      return waiting[probes++].promise;
    }
  });
  const checked = assert.rejects(selection, /test-cancelled/).then(() => { settled = true; });
  assert.equal(probes, 6);
  controller.abort(new Error("test-cancelled"));
  waiting.slice(0, 5).forEach(item => item.resolve(1));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  waiting[5].resolve(1);
  await checked;
  assert.equal(probes, 6);
});

test("711 fatal probe errors stop further rounds, drain outstanding work and redact exceptions", async () => {
  const gate = deferred<number | null>();
  let probes = 0;
  let settled = false;
  let selections = 0;
  const selection = rankSevenEleven(settings, {
    randomInt: () => { selections += 1; return 0; }, sessionId: sequentialSessions(),
    probe: async () => {
      if (++probes === 1) throw new Error(`SENSITIVE:${settings.password}`);
      return gate.promise;
    }
  });
  const checked = assert.rejects(selection, (error: Error) => /measurement/.test(error.message)
    && !error.message.includes(settings.password!) && !error.message.includes("SENSITIVE")).then(() => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(probes, 6);
  gate.resolve(1);
  await checked;
  assert.equal(probes, 6);
  assert.equal(selections, 1);
});

test("711 rejects broken session generation with a bounded retry before dispatch", async () => {
  let generated = 0;
  let probes = 0;
  await assert.rejects(rankSevenEleven(settings, {
    randomInt: () => 0, sessionId: () => { generated += 1; return "duplicate"; },
    probe: async () => { probes += 1; return 1; }
  }), /session generation/);
  assert.equal(generated, 65);
  assert.equal(probes, 0);
  for (const value of ["", "twelveChars1", "bad-session", "private:session", "line\n"]) {
    await assert.rejects(rankSevenEleven(settings, { randomInt: () => 0, sessionId: () => value }), /session generation/);
  }
});

test("711 rejects invalid province choice before dispatch", async () => {
  for (const value of [-1, 77, NaN, 1.5]) {
    await assert.rejects(rankSevenEleven(settings, { randomInt: () => value }), /province selection/);
  }
});

test("711 detached progress cannot break selection and probe mutation cannot replace winning credentials", async () => {
  const result = await rankSevenEleven(settings, {
    randomInt: () => 0, sessionId: sequentialSessions(),
    onProgress: () => { throw new Error("renderer detached"); },
    probe: async (_endpoint, _protocol, _signal, auth) => {
      auth!.password = "mutated";
      return 1;
    }
  });
  assert.equal(result.ranked.length, 20);
  assert.ok(result.ranked.every(candidate => candidate.auth?.password === settings.password));
});

test("711 conventional random sessions fit provider grammar and preserve all 20 candidates on one gateway", async () => {
  const result = await rankSevenEleven(settings, { randomInt: () => 0, probe: async () => 1 });
  const sessions = result.ranked.map(candidate => /-session-([A-Za-z0-9]+)-sessTime-20$/.exec(candidate.auth!.username)![1]);
  assert.equal(result.ranked.length, 20);
  assert.equal(new Set(sessions).size, 20);
  assert.ok(sessions.every(session => session.length === 11));
});
