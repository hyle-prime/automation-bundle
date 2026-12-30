import test from "node:test";
import assert from "node:assert/strict";
import { userDataDirectoriesFromCommandLine } from "./autoCreateProcessOwnership.js";

test("user-data-dir parser handles quoted and unquoted exact paths", () => {
  assert.deepEqual(userDataDirectoriesFromCommandLine(
    'orbita.exe --flag "--user-data-dir=C:\\Users\\One Profile" --user-data-dir C:\\profiles\\two'
  ), ["C:\\Users\\One Profile", "C:\\profiles\\two"]);
});

test("user-data-dir parser ignores unrelated flags", () => {
  assert.deepEqual(userDataDirectoriesFromCommandLine("orbita.exe --profile-directory=Default"), []);
});
