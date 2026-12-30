import assert from "node:assert/strict";
import { mkdir, symlink, mkdtemp, readdir, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Page } from "playwright";
import { enforceRetention } from "./utils/retention.js";
import { capturePage } from "./utils/screenshots.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "operator-retain-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const stamp = "2024-02-29T10-11-12-123Z-";
const old = stamp + "auto-create.jsonl";
const active = stamp + "quick-create.jsonl";
const foreign = ["old.jsonl", "settings.json", "result.csv", stamp + "custom.jsonl",
  stamp + "auto-create.jsonl.tmp", stamp + "user.png", "2024-02-31T10-11-12-123Z-discover.jsonl"];

test("age and size cleanup affect only known logs and honor active paths", async t => {
  const root = await fixture(t);
  for (const name of [...foreign, old, active]) {
    await writeFile(join(root, name), name);
    await utimes(join(root, name), 0, 0);
  }
  await enforceRetention(root, { maxAgeMs: 1, maxBytes: 0, exclude: [join(root, active)] });
  assert.deepEqual((await readdir(root)).sort(), [...foreign, active].sort());
});

test("parallel retention tolerates vanished entries and ignores unrelated bytes", async t => {
  const root = await fixture(t);
  await enforceRetention(join(root, "missing"), { maxAgeMs: 0, maxBytes: 0 });
  await writeFile(join(root, "large.txt"), "a".repeat(256));
  await writeFile(join(root, old), "x");
  await utimes(join(root, old), 0, 0);
  await writeFile(join(root, active), "y");
  await Promise.all(Array.from({ length: 8 }, () =>
    enforceRetention(root, { maxAgeMs: Infinity, maxBytes: 1 })));
  assert.deepEqual((await readdir(root)).sort(), [active, "large.txt"].sort());
});

test("capture retention only removes explicitly marked captures", async t => {
  const root = await fixture(t);
  const page = {
    screenshot: async ({ path }: { path: string }) => writeFile(path, "fake"),
    evaluate: async () => ({ title: "fake" })
  } as unknown as Page;
  const first = await capturePage(page, "fixture", root);
  assert.ok(first.screenshotPath);
  for (const name of [...foreign, old]) {
    await writeFile(join(root, name), "keep");
    await utimes(join(root, name), 0, 0);
  }
  for (const path of [first.screenshotPath, first.snapshotPath]) await utimes(path, 0, 0);
  const second = await capturePage(page, "second", root);
  assert.ok(second.screenshotPath);
  assert.deepEqual((await readdir(root)).map(name => join(root, name)).sort(),
    [...[...foreign, old].map(name => join(root, name)), second.screenshotPath, second.snapshotPath].sort());
});

test("retention never follows a redirected directory, even under an ancestor", async t => {
  const root = await fixture(t);
  const target = join(root, "real"), alias = join(root, "shortcut");
  await mkdir(join(target, "child"), { recursive: true });
  await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
  for (const sub of ["", "child"]) {
    await writeFile(join(target, sub, old), "keep");
    await enforceRetention(join(alias, sub), { maxAgeMs: Infinity, maxBytes: 0 });
    assert.ok((await readdir(join(target, sub))).includes(old));
  }
});

test("invalid budgets cannot delete data", async t => {
  const root = await fixture(t);
  await writeFile(join(root, old), "keep");
  for (const invalid of [NaN, -1]) {
    await assert.rejects(enforceRetention(root, { maxAgeMs: invalid, maxBytes: Infinity }), RangeError);
    await assert.rejects(enforceRetention(root, { maxAgeMs: Infinity, maxBytes: invalid }), RangeError);
    assert.deepEqual(await readdir(root), [old]);
  }
});

test("capture budget evicts a whole pair and protects both parts on exclusion", async t => {
  const root = await fixture(t);
  const stem = join(root, "operator-capture-" + "a".repeat(32) + "-test");
  for (const ext of [".json", ".png"]) await writeFile(stem + ext, "abc");
  const opts = { kind: "capture", maxAgeMs: Infinity, maxBytes: 3 } as const;
  await enforceRetention(root, { ...opts, maxBytes: 0, exclude: [stem + ".json"] });
  assert.equal((await readdir(root)).length, 2);
  await enforceRetention(root, opts);
  assert.deepEqual(await readdir(root), []);
});

test("capture failure leaves no orphan image and preserves unrelated files", async t => {
  const root = await fixture(t);
  await writeFile(join(root, "manual.png"), "keep");
  const page = {
    screenshot: async ({ path }: { path: string }) => writeFile(path, "fake"),
    evaluate: async () => { throw new Error("closed"); }
  } as unknown as Page;
  await assert.rejects(capturePage(page, "fake", root), /closed/);
  assert.deepEqual(await readdir(root), ["manual.png"]);
});

test("active alias protects the real log during a direct sweep", async t => {
  const root = await fixture(t);
  const dir = join(root, "real"), alias = join(root, "shortcut");
  await mkdir(dir);
  await symlink(dir, alias, process.platform === "win32" ? "junction" : "dir");
  for (const file of [active, old]) await writeFile(join(dir, file), "fixture");
  await enforceRetention(dir, { maxAgeMs: Infinity, maxBytes: 0, exclude: [join(alias, active)] });
  assert.deepEqual(await readdir(dir), [active]);
});

test("partial screenshot failure preserves only the successful JSON", async t => {
  const root = await fixture(t);
  const page = {
    screenshot: async ({ path }: { path: string }) => { await writeFile(path, "partial"); throw Error("interrupted"); },
    evaluate: async () => ({ title: "ok" })
  } as unknown as Page;
  const result = await capturePage(page, "fixture", root);
  assert.equal(result.screenshotPath, undefined);
  assert.deepEqual((await readdir(root)).map(name => join(root, name)), [result.snapshotPath]);
});
