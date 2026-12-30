import test from "node:test";
import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { PACKAGED_RELEASE_TRUST as trust } from "./noiCompiledReleaseTrust.js";
import { createDrainCheck, serveDrain, queryDrain } from "./noiCompanionDrain.js";
import type { AutoCreatePersistedSlot } from "../core/autoCreateTypes.js";

test("drain requires fresh release, unchanged identity, installation proof and no abort", async () => {
  const slot = {networkMode:"noi"} as AutoCreatePersistedSlot;
  const abort = new AbortController();
  const check = (query: typeof queryDrain, installed = true) =>
    createDrainCheck(trust, async () => installed, query)(slot, abort.signal);
  let old = "";
  const ok: typeof queryDrain = async (_, request) => old = request + " " + trust.releaseId + " 1";
  assert.equal(await check(ok), true);
  assert.equal(await check(async () => old), false);
  assert.equal(await check(ok, false), false);
  assert.equal(await check(async (_,req) => req+" old 1"), false);
  assert.equal(await check(async (_,req) => req+" "+trust.releaseId+" 0"), false);
  assert.equal(await check(async () => { throw Error("offline"); }), false);
  assert.equal(await check(async (...args) => {abort.abort(); return ok(...args);}), false);
});

test("actual pipe never accepts malformed requests or observes a busy queue as drained", async () => {
  const name = process.platform === "win32" ? "\\\\.\\pipe\\noi-drain-v1-"+randomUUID() : "/tmp/"+randomUUID();
  const seen: (number|null)[] = [];
  let idle = false;
  const server = createServer(socket => serveDrain(socket,"test",{
    isIdle: () => idle, isNativePidDrained(pid) {seen.push(pid);return pid===42;}
  }));
  server.listen(name);
  await once(server,"listening");
  const send = async (pid:string) => {
    const client=connect(name);
    await once(client,"connect");
    client.write("a".repeat(32)+" "+pid+"\n");
    let out="";
    for await (const part of client) out+=part;
    return out;
  };
  try {
    assert.match(await send("42"),/test 0\n$/);
    idle=true;
    assert.match(await send("42"),/test 1\n$/);
    assert.match(await send("0"),/test 0\n$/);
    assert.equal(await send("-1"),"");
    assert.deepEqual(seen,[42,null]);
    if(process.platform==="win32"){
      const id=name.split("\\").pop()!;
      await assert.rejects(queryDrain({...trust,releaseId:id.slice("noi-drain-v1-".length)},"a".repeat(32)+" 42",AbortSignal.timeout(3500)));
    }
  } finally {server.close();}
});

test("one query preserves each PID result and never reuses stale evidence", async () => {
  const slot = (pid: number) => ({networkMode:"noi", noiProcessIdentity:pid+":638000000000000000"} as AutoCreatePersistedSlot);
  const requests:string[] = [];
  const check = createDrainCheck(trust,async () => true,async (_,req) => {
    requests.push(req.split(" ")[1]);
    return req+" "+trust.releaseId+" 101";
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await Promise.all([71,72,73].map(pid=>check(slot(pid),signal))),[true,false,true]);
  assert.equal(await check(slot(71),signal),false);
  assert.deepEqual(requests,["71,72,73","71"]);
});

test("a busy PID in a second chunk does not invalidate the first 128 independent results", async () => {
  const sizes: number[] = [];
  const check = createDrainCheck(trust, async () => true, async (_, req) => {
    const pids = req.split(" ")[1].split(",");
    sizes.push(pids.length);
    return req + " " + trust.releaseId + " " + pids.map(pid => pid === "129" ? "0" : "1").join("");
  });
  const signal = new AbortController().signal;
  const values = await Promise.all(Array.from({length:130}, (_,i) =>
    check({networkMode:"noi", noiProcessIdentity:(i+1)+":638000000000000000"} as AutoCreatePersistedSlot, signal)));
  assert.deepEqual(sizes,[128,2]);
  assert.deepEqual(values.map((v,i)=>v?0:i+1).filter(Boolean),[129]);
});


test("companion drain performs a fresh lifecycle sweep before reporting, including legacy unknown PID",async()=>{
 const name=process.platform==="win32" ? "\\\\.\\pipe\\noi-dispose-"+randomUUID() : "/tmp/"+randomUUID();
 let sweepCount=0, swept=false;
 const server=createServer(socket=>serveDrain(socket,"test",{
  async sweepSessions(){sweepCount++;await Promise.resolve();swept=true;},
  isIdle:()=>true,isNativePidDrained:pid=>{assert.equal(swept,true);assert.equal(pid,null);return true;}
 }));
 server.listen(name);await once(server,"listening");
 try {
  const client=connect(name);await once(client,"connect");
  client.write("b".repeat(32)+" 0\n");
  let output="";for await(const chunk of client)output+=chunk;
  assert.match(output,/test 1\n$/);assert.equal(sweepCount,1);
 } finally {server.close();}
});
