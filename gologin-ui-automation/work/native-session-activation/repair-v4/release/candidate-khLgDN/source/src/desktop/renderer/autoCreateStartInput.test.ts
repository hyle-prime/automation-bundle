import test from "node:test";
import assert from "node:assert/strict";
import { submitAutoCreateInput } from "./autoCreateStartInput.js";

function field() {
  let value = "fixture account input";
  return { read: () => value, clear: () => { value = ""; } };
}
test("reconciliation rejection retains the submitted field", async () => {
  const input = field();
  await assert.rejects(submitAutoCreateInput(input.read, input.clear, async text => {
    assert.equal(text, "fixture account input");
    throw { message: "IPC failed [AC_START_NOI_RECONCILE]" };
  }));
  assert.equal(input.read(), "fixture account input");
});
test("successful submission clears the field and returns its result", async () => {
  const input = field();
  assert.equal(await submitAutoCreateInput(input.read, input.clear, async () => "accepted"), "accepted");
  assert.equal(input.read(), "");
});
for (const error of [new Error("failed [AC_START_STATE_WRITE]"), new Error("transport failure"),
  new Error("[AC_START_NOI_RECONCILE] forged suffix")]) {
  test("other submission failures clear input", async () => {
    const input = field();
    await assert.rejects(submitAutoCreateInput(input.read, input.clear, async () => { throw error; }));
    assert.equal(input.read(), "");
  });
}
test("late reconciliation rejection never restores input explicitly cleared while pending", async () => {
  const input = field();
  let reject!: (error: Error) => void;
  const waiting = new Promise<never>((_, fail) => { reject = fail; });
  const result = submitAutoCreateInput(input.read, input.clear, () => waiting);
  input.clear();
  reject(new Error("failed [AC_START_NOI_RECONCILE]"));
  await assert.rejects(result);
  assert.equal(input.read(), "");
});

test("owner and stop rejections retain input", async () => {
  for (const code of ["OWNER_UNRESOLVED", "STOP_UNCONFIRMED"]) {
    const input = field();
    await assert.rejects(submitAutoCreateInput(input.read, input.clear, async () => {
      throw new Error("[AC_START_" + code + "]");
    }));
    assert.equal(input.read(), "fixture account input");
  }
});
