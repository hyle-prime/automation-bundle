import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { makeNoiLatencyStore, type NoiLatencyCrypto, type NoiLatencyResume } from "./noiLatencyStore.js";

function fakeCrypto(): NoiLatencyCrypto {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    decryptString(value) {
      const d = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      d.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([d.update(value.subarray(28)), d.final()]).toString("utf8");
    }
  };
}
const resume = (): NoiLatencyResume => ({ enabled: true, peers: [{
  origin: "chrome-extension://" + "a".repeat(32), clientId: randomBytes(16).toString("hex"),
  key: randomBytes(32).toString("hex"), expires: Date.now() + 3_600_000
}] });
test("ciphertext only, exact roundtrip, atomic replacement without leftovers", t => {
  const base = mkdtempSync(join(tmpdir(), "noi-resume-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "resume"), file = join(dir, "sealed.bin");
  const store = makeNoiLatencyStore({ file, crypto: fakeCrypto() });
  const original = resume();
  assert.equal(store.load(), null);
  assert.equal(existsSync(dir), false);
  store.write(original);
  const encrypted = readFileSync(file);
  assert.deepEqual(store.load(), original);
  for (const atom of [original.peers[0].key, original.peers[0].clientId, original.peers[0].origin, "peers"]) {
    assert.equal(encrypted.includes(atom), false);
  }
  const next = { enabled: false, peers: [] };
  store.write(next);
  assert.deepEqual(store.load(), next);
  assert.notDeepEqual(readFileSync(file), encrypted);
  assert.deepEqual(readdirSync(dir), ["sealed.bin"]);
  if (process.platform !== "win32") assert.equal(lstatSync(file).mode & 0o077, 0);
});

test("fails closed on unavailable or failed encryption, and never creates files", t => {
  const base = mkdtempSync(join(tmpdir(), "noi-resume-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = join(base, "resume", "sealed.bin");
  const crypto = fakeCrypto();
  let availability = false;
  const injected = { ...crypto, isEncryptionAvailable: () => availability,
    encryptString: () => { throw new Error("provider detail must not escape"); } };
  const store = makeNoiLatencyStore({ file, crypto: injected });
  assert.equal(store.load(), null);
  assert.throws(() => store.write(resume()), /Không lưu/);
  availability = true;
  assert.throws(() => store.write(resume()), e => e instanceof Error && !e.message.includes("provider detail"));
  assert.deepEqual(readdirSync(base), []);
  makeNoiLatencyStore({ file, crypto }).write(resume());
  availability = false;
  assert.throws(() => store.load(), /Không đọc/);
});

test("rejects corrupt ciphertext, invalid encrypted payloads, and invalid writes", t => {
  const base = mkdtempSync(join(tmpdir(), "noi-resume-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = join(base, "resume", "sealed.bin");
  const crypto = fakeCrypto(), store = makeNoiLatencyStore({ file, crypto });
  const valid = resume();
  store.write(valid);
  const malformed: unknown[] = [null, [], { enabled: true, peers: [], extra: "x" },
    { enabled: true, peers: [...valid.peers, ...valid.peers] },
    ...["key", "clientId", "origin", "expires"].map(key => ({
      enabled: true, peers: [{ ...valid.peers[0], [key]: "must-not-escape" }]
    }))];
  for (const value of malformed) {
    assert.throws(() => store.write(value as NoiLatencyResume), /Không lưu/);
    assert.deepEqual(store.load(), valid);
    writeFileSync(file, crypto.encryptString(JSON.stringify(value)));
    assert.throws(() => store.load(), e => e instanceof Error && e.message.startsWith("Không đọc")
      && !e.message.includes("must-not-escape"));
    store.write(valid);
  }
  const ciphertext = readFileSync(file);
  ciphertext[15] ^= 1;
  writeFileSync(file, ciphertext);
  assert.throws(() => store.load(), /Không đọc/);
  writeFileSync(file, Buffer.alloc(65537));
  assert.throws(() => store.load(), /Không đọc/);
});

test("rejects linked file or directory without modifying content", t => {
  const base = mkdtempSync(join(tmpdir(), "noi-resume-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "resume"), file = join(dir, "sealed.bin"), actual = join(dir, "old.bin");
  const crypto = fakeCrypto(), store = makeNoiLatencyStore({ file, crypto });
  assert.throws(() => makeNoiLatencyStore({ file: "./relative", crypto }));
  assert.throws(() => makeNoiLatencyStore({ file: resolve(dir, "sealed.bin") + "/../elsewhere", crypto }));
  store.write(resume());
  renameSync(file, actual);
  const previous = readFileSync(actual);
  for (const makeLink of process.platform === "win32" ? [linkSync] : [symlinkSync, linkSync]) {
    makeLink(actual, file);
    assert.throws(() => store.load(), /Không đọc/);
    assert.throws(() => store.write(resume()), /Không lưu/);
    assert.deepEqual(readFileSync(actual), previous);
    assert.ok(existsSync(file));
    rmSync(file);
  }
  const alias = join(base, "alias");
  symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const linked = makeNoiLatencyStore({ file:join(alias,"old.bin"), crypto });
  assert.throws(() => linked.load(), /Không đọc/);
  assert.throws(() => linked.write(resume()), /Không lưu/);
  assert.deepEqual(readFileSync(actual), previous);
  assert.deepEqual(readdirSync(dir), ["old.bin"]);
  assert.ok(lstatSync(alias).isSymbolicLink());
});
