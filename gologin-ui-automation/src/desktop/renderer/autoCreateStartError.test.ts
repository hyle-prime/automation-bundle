import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { autoCreateStartErrorMessage } from "./autoCreateStartError.js";

test("Start reports a Nối reconciliation code received from another realm", () => {
  const error: unknown = runInNewContext('new Error("IPC failed. [AC_START_NOI_RECONCILE]")');
  assert.match(autoCreateStartErrorMessage(error), /\[AC_START_NOI_RECONCILE\]/);
});

test("Start never displays unrecognized IPC error content", () => {
  const result = autoCreateStartErrorMessage({ message: "private input [AC_START_FAKE]" });
  assert.match(result, /\[AC_START_TRANSPORT\]/);
  assert.doesNotMatch(result, /private input/);
});
