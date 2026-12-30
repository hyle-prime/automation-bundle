import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { acceptOwnedNativeBrokerAsync, nativeFrame } from "./noiNativeGateway.js";

for (const mode of ["stop", "disconnect", "write error"]) {
  test(mode + " isolates a throwing pending release", async () => {
    const from = new PassThrough();
    let finish!: (error?: Error | null) => void;
    const to = new Writable({ write(_chunk, _encoding, done) { finish = done; } });
    const ids = [1, 2, 3].map(i => i.toString(16).padStart(32, "0"));
    const attempts: string[] = [];
    let errors = 0;
    const stop = acceptOwnedNativeBrokerAsync(from, to, {
      admit: async () => ({
        ok: true as const, hello: "04" + "d".repeat(128),
        fingerprint: "e".repeat(12), installationProof: "f".repeat(128)
      })
    }, {
      isPending: () => true,
      releasePending(claim) {
        attempts.push(claim.clientId);
        if (attempts.length === 1) throw Error("release failed");
      }
    }, () => { errors++; });
    for (const [i, clientId] of ids.entries()) {
      from.write(nativeFrame({
        v: 1, op: "verified-native", requestId: clientId, clientId,
        origin: "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj",
        hello: "04" + "c".repeat(128), browserPid: i + 1, browserCreated: "100"
      }));
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(to.writableLength > 0, true);
    if (mode === "stop") stop();
    if (mode === "disconnect") from.emit("close");
    finish(Error("write failed"));
    await new Promise<void>(resolve => setImmediate(resolve));
    stop();
    assert.deepEqual(attempts, ids);
    assert.equal(errors, mode === "stop" ? 0 : 1);
  });
}
