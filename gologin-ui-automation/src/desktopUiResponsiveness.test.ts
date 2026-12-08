import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("live log rendering stays bounded and avoids per-event animation churn", async () => {
  const source = await readFile(join(
    process.cwd(),
    "src",
    "desktop",
    "renderer",
    "components",
    "LogStream.tsx"
  ), "utf8");

  assert.match(source, /const MAX_RENDERED_LOG_ROWS = 250/);
  assert.match(source, /logs\.slice\(firstRenderedIndex\)/);
  assert.match(source, /new WeakMap<LogRecord, number>\(\)/);
  assert.match(source, /const LogRow = memo/);
  assert.match(source, /element\.scrollTop = element\.scrollHeight/);
  assert.doesNotMatch(source, /motion\/react|AnimatePresence|<motion\./);
  assert.doesNotMatch(source, /behavior:\s*["']smooth["']/);
});

test("UI load protection does not discard retained logs or exported report data", async () => {
  const storeSource = await readFile(join(
    process.cwd(),
    "src",
    "desktop",
    "renderer",
    "store",
    "appStore.ts"
  ), "utf8");
  const canarySource = await readFile(join(process.cwd(), "scripts", "canary-registration-ui-load.ts"), "utf8");

  assert.match(storeSource, /logs: \[\.\.\.state\.logs, event\.record\]\.slice\(-1200\)/);
  assert.match(storeSource, /logs: state\.logs/);
  assert.match(canarySource, /const profileCount = 9/);
  assert.match(canarySource, /const retainedLogCount = 1_200/);
  assert.match(canarySource, /metrics\.maxFrameGapMs > 100/);
  assert.match(canarySource, /interactionMs > 1_000/);
});
