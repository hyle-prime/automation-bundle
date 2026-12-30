import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./desktop/main.ts", import.meta.url), "utf8");
const start = source.indexOf('app.on("second-instance",');
const end = source.indexOf('app.on("window-all-closed"', start);
assert.ok(start >= 0 && end > start, "the production second-instance handler must exist");
const handlerSource = source.slice(start, end);

function openAgain(mainWindow: unknown): void {
  let handler: (() => void) | undefined;
  runInNewContext(handlerSource, {
    mainWindow, quitting: false,
    app: {
      on(event: string, callback: () => void) {
        assert.equal(event, "second-instance");
        handler = callback;
      }
    }
  });
  assert.ok(handler);
  handler();
}

for (const minimized of [false, true]) {
  test(`opening Operator again shows the existing ${minimized ? "minimized" : "hidden"} window before focusing`, () => {
    const calls: string[] = [];
    let visible = false;
    const window = {
      isDestroyed: () => false,
      isMinimized: () => minimized,
      restore: () => { calls.push("restore"); },
      show: () => { visible = true; calls.push("show"); },
      focus: () => { assert.equal(visible, true); calls.push("focus"); }
    };
    openAgain(window);
    assert.deepEqual(calls, minimized ? ["restore", "show", "focus"] : ["show", "focus"]);
  });
}

test("repeated opens reuse the same Operator window without restoring a non-minimized window", () => {
  const calls: string[] = [];
  const window = {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: () => { calls.push("restore"); },
    show: () => { calls.push("show"); },
    focus: () => { calls.push("focus"); }
  };
  openAgain(window);
  openAgain(window);
  assert.deepEqual(calls, ["show", "focus", "show", "focus"]);
  assert.doesNotMatch(handlerSource, /createWindow\(|registerIpc\(|new JobRunner/);
});

test("a second launch safely ignores an absent or destroyed Operator window", () => {
  assert.doesNotThrow(() => openAgain(undefined));
  const window = {
    isDestroyed: () => true,
    isMinimized: () => { throw new Error("destroyed window must not be accessed"); }
  };
  assert.doesNotThrow(() => openAgain(window));
});
