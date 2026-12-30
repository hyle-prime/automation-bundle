import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reportCsv, writeReportAtomically } from "./reportExport.js";
import Papa from "papaparse";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "operator-report-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "report.csv") };
}

test("export creates and replaces complete UTF-8 files without truncating the old inode", async t => {
  const { dir, path } = await fixture(t);
  const original = "name,value\r\nold,123456789";
  const next = "name,value\r\nMới,✓";
  await writeReportAtomically(path, original);
  const previous = join(dir, "previous.csv");
  await link(path, previous);
  await writeReportAtomically(path, next);
  assert.deepEqual(await readFile(path), Buffer.from(next));
  assert.equal(await readFile(previous, "utf8"), original);
  assert.deepEqual((await readdir(dir)).sort(), ["previous.csv", "report.csv"]);
});

test("partial write failure propagates and leaves the original intact", async t => {
  const { dir, path } = await fixture(t);
  await writeFile(path, "original");
  const failure = new Error("synthetic interrupted write");
  // FileHandle.writeFile accepts async iterables. Inject a fault after a real chunk.
  async function* interrupted() {
    yield Buffer.from("partial");
    throw failure;
  }
  await assert.rejects(writeReportAtomically(path, interrupted() as unknown as string), e => e === failure);
  assert.equal(await readFile(path, "utf8"), "original");
  assert.deepEqual(await readdir(dir), ["report.csv"]);
});

test("rename failure preserves destination and cleans temporary file", async t => {
  const { dir, path } = await fixture(t);
  await mkdir(path);
  const marker = join(path, "marker");
  await writeFile(marker, "original");
  await assert.rejects(writeReportAtomically(path, "new"), { code: /^(EPERM|EISDIR|EACCES|ENOTEMPTY|EEXIST)$/ });
  assert.equal(await readFile(marker, "utf8"), "original");
  assert.deepEqual(await readdir(dir), ["report.csv"]);
});

test("CSV includes sparse columns in first-seen order and keeps Unicode", () => {
  const csv = reportCsv([{ a: 1 }, { a: 2, b: "Mới,3" }, { c: false }]);
  const parsed = Papa.parse(csv, { header: true });
  assert.deepEqual(parsed.meta.fields, ["a", "b", "c"]);
  assert.deepEqual(parsed.data[1], { a: "2", b: "Mới,3", c: "" });
  assert.deepEqual(parsed.data[2], { a: "", b: "", c: "false" });
  assert.equal(reportCsv([]), "");
  assert.equal(reportCsv({ a: 1 }), "a\r\n1");
});
