import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuccessCountReader } from "./autoCreateSuccessCount.js";

test("missing, blank, duplicate, appended and truncated lines, and unreadable source", async t => {
  const dir = await mkdtemp(join(tmpdir(), "operator-count-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "test.txt");
  const count = createSuccessCountReader(file);
  assert.equal(await count(), 0);
  await writeFile(file, "\uFEFFone\r\n \n\r\none");
  assert.deepEqual(await Promise.all([count(), count()]), [2, 2]);
  await appendFile(file, "\nthree\n");
  assert.equal(await count(), 3);
  await writeFile(file, "");
  assert.equal(await count(), 0);
  assert.equal(await createSuccessCountReader(dir)(), null);
});
