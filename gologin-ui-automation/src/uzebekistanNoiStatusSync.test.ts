import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncUzebekistanNoiStatus } from "./core/uzebekistanNoiStatusSync.js";
import { UZEBEKISTAN_NOI_KEY, UZEBEKISTAN_NOI_STATUS } from "./core/uzebekistanNoiStatusAssets.js";

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "uz-options-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "extension-id");
  await mkdir(target);
  const manifest = { name: "Uzebekistan v1.0.83", version: "1.0.83", key: UZEBEKISTAN_NOI_KEY, options_ui: { page: "noi-status/index.html" } };
  await writeFile(join(target, "manifest.json"), JSON.stringify(manifest));
  await writeFile(join(target, "background.js"), "keep worker");
  await writeFile(join(target, "profile.local"), "keep local metadata");
  return { root, target, manifest, status: join(target, "noi-status") };
}

async function complete(status: string) {
  for (const [name, content] of Object.entries(UZEBEKISTAN_NOI_STATUS)) {
    assert.equal(await readFile(join(status, name), "utf8"), content);
  }
}

test("missing whole options directory restored with correct Uzbekistan identity and idempotent retry", async t => {
  const f = await fixture(t);
  const before = await readFile(join(f.target, "manifest.json"));
  assert.deepEqual(await syncUzebekistanNoiStatus(f.root), { checked: 1, repaired: 1 });
  await complete(f.status);
  assert.deepEqual(await readFile(join(f.target, "manifest.json")), before);
  assert.equal(await readFile(join(f.target, "background.js"), "utf8"), "keep worker");
  assert.equal(await readFile(join(f.target, "profile.local"), "utf8"), "keep local metadata");
  assert.deepEqual(await syncUzebekistanNoiStatus(f.root), { checked: 1, repaired: 0 });
  assert.match(UZEBEKISTAN_NOI_STATUS["ready.js"], /oeiofggfobphplhofdknonobekddbpgm/);
  assert.match(UZEBEKISTAN_NOI_STATUS["view.js"], /oeiofggfobphplhofdknonobekddbpgm/);
});

test("partial publication and orphan staging file recover on a fresh invocation", async t => {
  const f = await fixture(t);
  await mkdir(f.status);
  await writeFile(join(f.status, "index.html"), UZEBEKISTAN_NOI_STATUS["index.html"]);
  await writeFile(join(f.status, ".noi-status-orphan.tmp"), "interrupted write");
  assert.equal((await syncUzebekistanNoiStatus(f.root)).repaired, 1);
  await complete(f.status);
  assert.equal(await readFile(join(f.status, ".noi-status-orphan.tmp"), "utf8"), "interrupted write");
});

test("concurrent restoration publishes complete files without replacing winners", async t => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({ length: 6 }, () => syncUzebekistanNoiStatus(f.root)));
  assert.ok(results.every(result => result.checked === 1));
  await complete(f.status);
  assert.deepEqual((await readdir(f.status)).sort(), Object.keys(UZEBEKISTAN_NOI_STATUS).sort());
});

test("existing unrecognized options bytes block preparation without overwriting or partial repair", async t => {
  const f = await fixture(t);
  await mkdir(f.status);
  await writeFile(join(f.status, "view.js"), "custom revision");
  await assert.rejects(syncUzebekistanNoiStatus(f.root), /retained unchanged/);
  assert.deepEqual(await readdir(f.status), ["view.js"]);
  assert.equal(await readFile(join(f.status, "view.js"), "utf8"), "custom revision");
});

test("another key, unrelated extension, or another options page are untouched", async t => {
  const f = await fixture(t);
  for (const change of [{ key: "different" }, { name: "Other extension" }, { options_ui: { page: "other.html" } }, { options_ui: undefined }]) {
    await writeFile(join(f.target, "manifest.json"), JSON.stringify({ ...f.manifest, ...change }));
    assert.deepEqual(await syncUzebekistanNoiStatus(f.root), { checked: 0, repaired: 0 });
    assert.deepEqual((await readdir(f.target)).sort(), ["background.js", "manifest.json", "profile.local"]);
  }
});

test("legacy version retains its manifest and receives only the missing options files", async t => {
  const f = await fixture(t);
  const manifest = JSON.stringify({ ...f.manifest, name: "Uzebekistan v1.0.82", version: "1.0.82" });
  await writeFile(join(f.target, "manifest.json"), manifest);
  assert.equal((await syncUzebekistanNoiStatus(f.root)).repaired, 1);
  assert.equal(await readFile(join(f.target, "manifest.json"), "utf8"), manifest);
  await complete(f.status);
});

test("file occupying options directory blocks without deleting user content", async t => {
  const f = await fixture(t);
  await writeFile(f.status, "keep me");
  await assert.rejects(syncUzebekistanNoiStatus(f.root), /Unsafe options asset path/);
  assert.equal(await readFile(f.status, "utf8"), "keep me");
});

test("junction options directory cannot redirect repair outside the extension", async t => {
  const f = await fixture(t);
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await symlink(outside, f.status, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(syncUzebekistanNoiStatus(f.root), /Unsafe options asset path/);
  assert.deepEqual(await readdir(outside), []);
});

test("missing root and unrelated malformed manifests are tolerated", async t => {
  const f = await fixture(t);
  assert.deepEqual(await syncUzebekistanNoiStatus(join(f.root, "absent")), { checked: 0, repaired: 0 });
  for (const bytes of ["{", "null", "[]"]) {
    await writeFile(join(f.target, "manifest.json"), bytes);
    assert.deepEqual(await syncUzebekistanNoiStatus(f.root), { checked: 0, repaired: 0 });
  }
});
