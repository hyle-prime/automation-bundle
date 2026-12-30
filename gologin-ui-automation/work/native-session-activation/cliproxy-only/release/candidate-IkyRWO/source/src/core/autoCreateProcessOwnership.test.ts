import test from "node:test";
import assert from "node:assert/strict";
import { userDataDirectoriesFromCommandLine, processInventoryErrorCode, inspectOwnedProfileProcess, withFreshProcessInventory, retryProfileInventory } from "./autoCreateProcessOwnership.js";

test("user-data-dir parser handles quoted and unquoted exact paths", () => {
  assert.deepEqual(userDataDirectoriesFromCommandLine(
    'orbita.exe --flag "--user-data-dir=C:\\Users\\One Profile" --user-data-dir C:\\profiles\\two'
  ), ["C:\\Users\\One Profile", "C:\\profiles\\two"]);
});

test("user-data-dir parser ignores unrelated flags", () => {
  assert.deepEqual(userDataDirectoriesFromCommandLine("orbita.exe --profile-directory=Default"), []);
});

test("inventory failure classification never returns raw command lines or sensitive error text", () => {
  const cases = [
    [{ stderr: "browser command line unavailable: private@example.invalid" }, "BROWSER_COMMAND_UNAVAILABLE"],
    [{ stderr: "ambiguous profile process directory" }, "AMBIGUOUS_DIRECTORY"],
    [{ code: "ENOENT", stderr: "sensitive details" }, "EXECUTABLE_MISSING"],
    [{ code: "EACCES" }, "ACCESS_DENIED"],
    [{ killed: true }, "TIMEOUT"],
    [{ stderr: "private@example.invalid" }, "OTHER"],
    [new Error("private@example.invalid"), "OTHER"]
  ] as const;
  for (const [error, expected] of cases) assert.equal(processInventoryErrorCode(error), expected);
});

test("process enumeration failures never prove that an owned browser has stopped", async () => {
  const result = await inspectOwnedProfileProcess("a".repeat(24), "C:\\profiles", undefined,
    new AbortController().signal, async () => { throw new Error("inventory unavailable"); });
  assert.equal(result, "unknown");
});

const unreadableBrowser = () => ({ stderr: "browser command line unavailable" });

test("a transient unreadable browser requires a complete fresh scan", async () => {
  let scans = 0;
  const result = await withFreshProcessInventory(async () => {
    scans++;
    if (scans === 1) throw unreadableBrowser();
    // A replacement process can be found in the second inventory. Do not reuse
    // an earlier empty result or treat an unreadable PID as a stopped browser.
    return { directory: "C:\\profiles\\current", present: true };
  });
  assert.deepEqual(result, { directory: "C:\\profiles\\current", present: true });
  assert.equal(scans, 2);
});

test("persistent unreadable browser remains unknown after one fresh retry", async () => {
  let scans = 0;
  const result = await inspectOwnedProfileProcess("a".repeat(24), "C:\\profiles", undefined,
    new AbortController().signal, () => withFreshProcessInventory(async () => {
      scans++;
      throw unreadableBrowser();
    }));
  assert.equal(result, "unknown");
  assert.equal(scans, 2);
});

test("a fresh scan failure never turns the original error into absence", async () => {
  let scans = 0;
  const denied = { code: "EACCES" };
  await assert.rejects(withFreshProcessInventory(async () => {
    if (++scans === 1) throw unreadableBrowser();
    throw denied;
  }), error => error === denied);
  assert.equal(scans, 2);
});

test("successful inventory and non-transient failures are not retried", async () => {
  let scans = 0;
  assert.equal(await withFreshProcessInventory(async () => { scans++; return false; }), false);
  assert.equal(scans, 1);
  const denied = { code: "EACCES" };
  await assert.rejects(withFreshProcessInventory(async () => { scans++; throw denied; }), error => error === denied);
  assert.equal(scans, 2);
});

test("startup inventory retries once and does not continue until available", async () => {
  let scans = 0;
  await assert.rejects(retryProfileInventory(async () => {
    if (++scans < 4) throw unreadableBrowser();
    return "verified";
  }, new AbortController().signal, async () => {}), error => processInventoryErrorCode(error) === "BROWSER_COMMAND_UNAVAILABLE");

  assert.equal(scans, 2);
});

test("startup inventory stops retrying when the operation is cancelled", async () => {
  const controller = new AbortController();
  await assert.rejects(retryProfileInventory(async () => { throw unreadableBrowser(); }, controller.signal,
    async () => { controller.abort(); }));
});

import * as ownership from "./autoCreateProcessOwnership.js";
const id = "a".repeat(24);
const root = "C:\\Fake Browser";
const dir = root + "\\" + id;
const ticks = "638000000000000000";
const row = { name: "chrome.exe", pid: 17, created: ticks, command: 'chrome.exe --user-data-dir="' + dir + '"' };
const unreadable = { ...row, command: null };
const snapshot = (...rows: unknown[]) => JSON.stringify({ complete: true, count: rows.length, rows });
const inspect = (provider: () => Promise<string>, expected?: string, observed?: string, signal = new AbortController().signal) =>
  ownership.inspectProfileEvidence(id, root, observed, signal, expected, provider);

test("embedded text and positional arguments cannot impersonate switches", () => {
  for (const command of ['chrome.exe --note="test --user-data-dir=C:\\fake more"', 'chrome.exe -- --user-data-dir=C:\\fake']) {
    assert.deepEqual(userDataDirectoriesFromCommandLine(command), []);
  }
});
test("PID alone cannot authorize a matching synthetic receiver", async () => {
  assert.equal(await ownership.sameBrowser(dir, "17", async () => "17"), false);
});
test("complete empty, exact Win32 path, distinct prefix, child and main", async () => {
  const child = { ...row, pid: 19, command: row.command + " --type=renderer" };
  const other = { ...row, pid: 18, command: row.command.replace(id,id+"b") };
  assert.deepEqual(await inspect(async () => snapshot()), {state:"stopped"});
  assert.deepEqual(await inspect(async () => snapshot(other)), {state:"stopped"});
  const main = {...row, command:'"C:\\Apps\\chrome.exe" "--user-data-dir=' + dir.toUpperCase().replaceAll("\\","/") + '/"'};
  for (const rows of [[child,other,main], [main,other,child]]) {
    assert.deepEqual(await inspect(async () => snapshot(...rows), "17:"+ticks, dir+"\\"),
      {state:"running", directory:dir, identity:"17:"+ticks});
  }
  assert.equal((await inspect(async () => snapshot(child))).state, "unknown");
});
for (const [name, raw, reason] of [
  ["invalid JSON", "{", "INVALID_JSON"], ["empty stdout", "", "INVALID_JSON"],
  ["partial", '{"complete":false,"rows":[],"count":0}', "INCOMPLETE_INVENTORY"],
  ["truncated rows", '{"complete":true,"rows":[],"count":1}', "INCOMPLETE_INVENTORY"],
  ["duplicate", snapshot(row,row), "DUPLICATE_PROCESS"],
  ["missing creation time", snapshot({...row,created:null}), "INVALID_IDENTITY"],
  ["ambiguous", snapshot(row,{...row,pid:18}), "AMBIGUOUS_DIRECTORY"],
  ["two switches", snapshot({...row,command:row.command+" --user-data-dir=C:\\other"}), "AMBIGUOUS_DIRECTORY"],
  ["relative", snapshot({...row,command:"chrome.exe --user-data-dir=relative"}), "INVALID_DIRECTORY"],
  ["unquoted whitespace", snapshot({...row, command:"chrome.exe --user-data-dir="+dir}), "INVALID_COMMAND"],
  ["unclosed quote", snapshot({...row,command:row.command.slice(0,-1)}), "INVALID_COMMAND"],
  ["non-browser", snapshot({...row,name:"notchrome.exe"}), "IDENTITY_CONFLICT"],
  ["changed PID timestamp", snapshot({...row,created:"638000000000000001"}), "IDENTITY_CONFLICT"],
  ["same PID elsewhere", snapshot({...row,command:row.command.replace(id,id+"b")}), "IDENTITY_CONFLICT"]
] as const) test("closed on " + name, async () => {
  assert.deepEqual(await inspect(async () => raw, "17:"+ticks), {state:"unknown", reason});
});
for (const [name, second, retryReason, state] of [
  ["persistent", unreadable,"PERSISTENT","unknown"],
  ["recovered", row,"RECOVERED","running"],
  ["reused", {...row,created:"638000000000000001"},"PID_REUSED","unknown"],
  ["disappeared", undefined,"DISAPPEARED","unknown"]
] as const) test("unreadable browser " + name, async () => {
  let count=0;
  const result = await inspect(async () => ++count===1 ? snapshot(unreadable) : second ? snapshot(second) : snapshot());
  assert.equal(count,2);
  assert.equal(result.state,state);
  assert.equal(result.retryReason,retryReason);
});
test("cancel during snapshot, wrong directory and provider failure cannot leak evidence", async () => {
  const c = new AbortController();
  assert.deepEqual(await inspect(async () => { c.abort(); return snapshot(row); }, undefined, undefined, c.signal),
    {state:"unknown",reason:"CANCELLED"});
  let calls=0;
  assert.equal((await inspect(async () => { calls++; return snapshot(); }, undefined, dir+"X")).state,"unknown");
  assert.equal(calls,0);
  for (const [code,reason] of [["EACCES","ACCESS_DENIED"],["ETIMEDOUT","TIMEOUT"],["ENOENT","EXECUTABLE_MISSING"],["UNKNOWN","OTHER"]]) {
    const result = await inspect(async () => { calls++; throw {code,stderr:"private@example.invalid",command:dir}; });
    assert.deepEqual(result,{state:"unknown",reason});
  }
  assert.equal(calls,4);
});

test("only complete absence returns null, wrappers cannot multiply classified retries", async () => {
  assert.equal(await ownership.findRunningProfileDirectory(id,root,async () => snapshot()),null);
  assert.equal(await ownership.findRunningProfileDirectory(id,root,async () => snapshot(row)),dir);
  for (const command of [null, "", "  ", undefined]) {
    let scans = 0;
    await assert.rejects(retryProfileInventory(() => ownership.findRunningProfileDirectory(id,root,async () => {
      scans++;
      return snapshot({...row,command});
    }), new AbortController().signal, async () => assert.fail("outer retry")),
    error => processInventoryErrorCode(error) === "BROWSER_COMMAND_UNAVAILABLE");
    assert.equal(scans,2);
  }
});
test("second scan access failure preserves reason, no partial snapshot promoted", async () => {
  let count = 0;
  const result = await inspect(async () => {
    if (++count === 1) return snapshot(row, {...unreadable,pid:18});
    throw {code:"EPERM",stderr:dir};
  });
  assert.deepEqual(result,{state:"unknown",reason:"ACCESS_DENIED",retryReason:"UNCONFIRMED"});
  assert.equal(count,2);
});
test("absolute paths only, canonical drive root, no traversal or short names", async () => {
  for (const invalid of ["C:foo", "\\relative", "C:\\..\\Foo", "C:\\PROGRA~1", "C:\\foo.", "\\\\?\\C:\\foo"]) {
    const result = await inspect(async () => snapshot({...row,command:"chrome.exe --user-data-dir="+invalid}));
    assert.deepEqual(result,{state:"unknown",reason:"INVALID_DIRECTORY"});
  }
  const path = "C:\\"+id;
  const result = await ownership.inspectProfileEvidence(id,"C:\\",undefined,new AbortController().signal,
    undefined,async () => snapshot({...row,command:"chrome.exe --user-data-dir="+path}));
  assert.deepEqual(result,{state:"running",identity:"17:"+ticks,directory:path});
});

test("provider must track the expected PID even after a non-browser reuses it", async () => {
  const result = await ownership.inspectProfileEvidence(id,root,dir,new AbortController().signal,"17:"+ticks,
    async (expectedPid?: number) => expectedPid === 17 ?
      snapshot({ ...row, name: "editor.exe", command: "editor.exe", created: String(BigInt(ticks)+1n) }) : snapshot());
  assert.deepEqual(result,{state:"unknown", reason:"IDENTITY_CONFLICT"});
});

test("separated profile switch is lexical only and never proves absence or ownership", async () => {
  const command = 'chrome.exe --user-data-dir "' + dir + '"';
  assert.deepEqual(userDataDirectoriesFromCommandLine(command), [dir]);
  for (const expected of [undefined, "17:" + ticks]) {
    assert.deepEqual(await inspect(async () => snapshot({...row,command}), expected),
      {state:"unknown", reason:"INVALID_COMMAND"});
  }
});

const later = { ...row, created: "638000000000000010", command: row.command.replace(id, "b".repeat(24)) };
const pidWitness = { operationId: "old-owner", networkMode: "noi", profileId: id, localProfileDirectory: dir,
  noiProcessIdentity: "17:" + ticks };
async function confirmReused(first: string, second = first, witness = pidWitness) {
  const seen: (number | undefined)[] = [];
  const confirmed = await ownership.confirmDetachedPidReuse(witness, root, new AbortController().signal,
    async pid => { seen.push(pid); return seen.length === 1 ? first : second; });
  return { confirmed, seen };
}
test("a detached PID in a different directory needs two complete stable checks and never proves ordinary closure", async () => {
  assert.deepEqual(await confirmReused(snapshot(later)), {confirmed:true, seen:[17,17]});
  assert.deepEqual(await inspect(async () => snapshot(later), pidWitness.noiProcessIdentity),
    {state:"unknown",reason:"IDENTITY_CONFLICT"});
});
test("detached PID reuse rejects a reopened directory, ambiguous inventory, clock reversal and identity changes", async () => {
  const clean = snapshot(later);
  for (const raw of [snapshot(row), snapshot({ ...later, command: row.command }), snapshot({ ...later, created: ticks }),
    snapshot({ ...later, created: "637000000000000000" }), snapshot(later, {...row,pid:24}),
    snapshot(later, {...row,pid:24,command:row.command+" --type=renderer"}), snapshot(later,{...unreadable,pid:55}),
    snapshot({...later,command:null}), snapshot(later,later), snapshot(), '{"complete":false,"rows":[],"count":0}', "{"]) {
    assert.equal((await confirmReused(raw,clean)).confirmed,false);
    assert.equal((await confirmReused(clean,raw)).confirmed,false);
  }
  assert.equal((await confirmReused(clean,snapshot({...later,created:"638000000000000020"}))).confirmed,false);
  for (const fields of [{ networkMode:"gologin" },{ localProfileDirectory:dir+"x" },{ localProfileDirectory:"" },
      { noiProcessIdentity:"17" },{ profileId:"wrong" }]) {
    assert.equal((await confirmReused(clean,clean,{ ...pidWitness,...fields })).confirmed,false);
  }
});
test("detached confirmation is cancelled during either probe and fails closed on a provider error", async () => {
  for (const abortAt of [1,2]) {
    const ctl=new AbortController();
    let count=0;
    assert.equal(await ownership.confirmDetachedPidReuse(pidWitness, root, ctl.signal, async () => {
      if (++count === abortAt) ctl.abort();
      return snapshot(later);
    }),false);
    assert.equal(count,abortAt);
  }
  assert.equal(await ownership.confirmDetachedPidReuse(pidWitness,root,new AbortController().signal,
    async () => {throw Error("unavailable");}),false);
});
test("unreadable crash reporter cannot obscure a verified profile, but an unreadable browser still blocks absence", async () => {
  const helper = { ...unreadable, pid: 66, name: "chrome_crashpad_handler.exe" };
  assert.equal((await inspect(async () => snapshot(row, helper))).state, "running");
  assert.equal((await inspect(async () => snapshot(helper), "66:" + ticks)).state, "unknown");
  assert.equal((await inspect(async () => snapshot(unreadable))).state, "unknown");
});
test("startup can confirm a stable main in two scans despite an unreadable peer, without relaxing absence", async () => {
  const peer = { ...unreadable, pid: 66 };
  const start = (raw: () => Promise<string>) => ownership.inspectStartupProfile(id, root, undefined, new AbortController().signal, undefined, raw);
  assert.equal((await start(async () => snapshot(row, peer))).state, "running");
  assert.equal((await start(async () => snapshot(peer))).state, "unknown");
  assert.equal((await inspect(async () => snapshot(row, peer))).state, "unknown");
  let scans = 0;
  assert.equal((await start(async () => snapshot({ ...row, pid: ++scans }, peer))).state, "unknown");
  assert.equal((await start(async () => snapshot(row, {...row,pid:44}, peer))).state, "unknown");
});
