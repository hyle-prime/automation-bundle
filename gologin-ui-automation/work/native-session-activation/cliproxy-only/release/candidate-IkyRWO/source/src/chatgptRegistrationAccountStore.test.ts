import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendChatGptRegistrationAccount } from "./core/chatgptRegistrationAccountStore.js";

test("registration account TXT store writes email, password, and TOTP secret exactly once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-registration-accounts-"));
  const path = join(directory, "accounts.txt");
  try {
    const record = {
      runId: "run-a",
      email: "first@example.test",
      password: "password-a",
      totpSecret: "JBSWY3DPEHPK3PXP"
    };
    const results = await Promise.all([
      appendChatGptRegistrationAccount(record, { path }),
      appendChatGptRegistrationAccount(record, { path })
    ]);
    assert.equal(results.filter((result) => result.appended).length, 1);
    assert.equal(
      await readFile(path, "utf8"),
      "first@example.test\tpassword-a\tJBSWY3DPEHPK3PXP\n"
    );

    await appendChatGptRegistrationAccount({
      runId: "run-b",
      email: "second@example.test",
      password: "password-b",
      totpSecret: "GEZDGNBVGY3TQOJQ"
    }, { path });
    await assert.rejects(
      appendChatGptRegistrationAccount({
        runId: "run-c",
        email: "first@example.test",
        password: "different-password",
        totpSecret: "KRUGS4ZANFZSAYJA"
      }, { path }),
      /second record for the same registration email/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("registration account TXT store rejects TAB and newline injection", async () => {
  await assert.rejects(
    appendChatGptRegistrationAccount({
      runId: "invalid-run",
      email: "invalid@example.test",
      password: "password\twith-tab",
      totpSecret: "JBSWY3DPEHPK3PXP"
    }, { path: join(tmpdir(), "must-not-be-created.txt") }),
    /single-line value without TAB/
  );
});

test("registration account TXT store rejects an invalid TOTP secret", async () => {
  await assert.rejects(
    appendChatGptRegistrationAccount({
      runId: "invalid-totp-run",
      email: "invalid-totp@example.test",
      password: "password",
      totpSecret: "NOT-A-TOTP-SECRET"
    }, { path: join(tmpdir(), "must-not-be-created-invalid-totp.txt") }),
    /totpSecret is invalid/
  );
});
