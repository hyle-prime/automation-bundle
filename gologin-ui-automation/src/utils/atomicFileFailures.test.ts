import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicWriteFile, readJsonStrict } from "./atomicFile.js";

function valid(value: unknown): value is { revision: number } {
  return typeof value === "object" && value !== null && "revision" in value && typeof value.revision === "number";
}

for (const fault of ["sync", "sync+close", "close", "rename", "rename+unlink"] as const) {
  test("atomic write preserves committed bytes after failed " + fault, async (t) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "atomic-failure-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const path = join(dir, "state.json");
    const original = '{ "revision": 1 }\n';
    const next = '{"revision":2}';
    await fs.writeFile(path, original);
    const failure = Object.assign(new Error(fault), { code: fault === "sync" ? "EIO" : "EPERM" });
    const { open, rename, unlink } = fs;
    let temporary = "";
    let renameAttempts = 0;
    const warnings = t.mock.method(console, "warn", () => {});
    try {
      t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (String(args[0]).startsWith(path + ".")) {
          temporary = String(args[0]);
          if (fault.includes("close")) {
            const close = handle.close.bind(handle);
            t.mock.method(handle, "close", async () => { await close(); throw fault === "close" ? failure : Error("secondary"); });
          }
          if (fault.startsWith("sync")) t.mock.method(handle, "sync", async () => { throw failure; });
        }
        return handle;
      });
      t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
        if (args[1] !== path) return rename(...args);
        renameAttempts++;
        assert.equal(args[0], temporary);
        assert.equal(await fs.readFile(temporary, "utf8"), next);
        throw failure;
      });
      if (fault === "rename+unlink") {
        t.mock.method(fs, "unlink", async (file: Parameters<typeof unlink>[0]) => {
          if (file === temporary) throw new Error("cleanup failed");
          return unlink(file);
        });
      }
      syncBuiltinESMExports();
      await assert.rejects(atomicWriteFile(path, next), (error) => error === failure);
      assert.deepEqual(warnings.mock.calls.map(call => call.arguments), fault === "rename+unlink"
        ? [["Atomic write failed and its temporary file could not be removed."]] : []);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(renameAttempts, fault.startsWith("rename") ? 1 : 0);
    assert.equal(await fs.readFile(path, "utf8"), original);
    assert.deepEqual(await readJsonStrict(path, valid), { revision: 1 });
    if (fault === "rename+unlink") {
      assert.equal(await fs.readFile(temporary, "utf8"), next);
      await fs.unlink(path);
      assert.equal(await readJsonStrict(path, valid), null);
    } else {
      assert.deepEqual(await fs.readdir(dir), ["state.json"]);
    }
    await atomicWriteFile(path, '{"revision":3}');
    assert.deepEqual(await readJsonStrict(path, valid), { revision: 3 });
  });
}