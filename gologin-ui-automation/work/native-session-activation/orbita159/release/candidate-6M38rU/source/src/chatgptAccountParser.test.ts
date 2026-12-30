import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  parseChatGptAccountLines,
  redactChatGptSensitive,
  safeChatGptAccountPreview
} from "./core/chatgptAccountParser.js";
import { generateTotpCode } from "./core/totpService.js";

const testSecret = "JBSWY3DPEHPK3PXP";

test("parses valid tab-separated ChatGPT account lines", () => {
  assert.deepEqual(parseChatGptAccountLines(`user@example.com\tpass123\t${testSecret}`), [
    { username: "user@example.com", password: "pass123", totpSecret: testSecret }
  ]);
});

test("keeps ChatGPT account line order", () => {
  assert.deepEqual(parseChatGptAccountLines([
    `first@example.com\tpass1\t${testSecret}`,
    `second@example.com\tpass2\t${testSecret}`,
    `third@example.com\tpass3\t${testSecret}`
  ].join("\n")).map((account) => account.username), [
    "first@example.com",
    "second@example.com",
    "third@example.com"
  ]);
});

test("ignores empty ChatGPT account lines", () => {
  assert.deepEqual(parseChatGptAccountLines(`\nuser@example.com\tpass123\t${testSecret}\r\n\n`), [
    { username: "user@example.com", password: "pass123", totpSecret: testSecret }
  ]);
});

test("rejects missing ChatGPT account username", () => {
  assert.throws(() => parseChatGptAccountLines(`\tpass123\t${testSecret}`), /missing username/);
});

test("rejects missing ChatGPT account password", () => {
  assert.throws(() => parseChatGptAccountLines(`user@example.com\t\t${testSecret}`), /missing password/);
});

test("rejects missing ChatGPT account TOTP secret", () => {
  assert.throws(() => parseChatGptAccountLines("user@example.com\tpass123\t"), /missing 2FA secret/);
});

test("rejects extra ChatGPT account columns", () => {
  assert.throws(() => parseChatGptAccountLines(`user@example.com\tpass123\t${testSecret}\textra`), /exactly/);
});

test("rejects duplicate accounts by default and allows only explicit reuse", () => {
  const duplicate = [
    `User@example.com\tpass123\t${testSecret}`,
    `user@example.com\tpass456\t${testSecret}`
  ].join("\n");
  assert.throws(() => parseChatGptAccountLines(duplicate), /duplicates line 1.*allowAccountReuse is false/);
  assert.equal(parseChatGptAccountLines(duplicate, { allowAccountReuse: true }).length, 2);
});

test("masks ChatGPT credentials in safe preview", () => {
  const account = parseChatGptAccountLines(`user@example.com\tpass123\t${testSecret}`)[0]!;
  assert.deepEqual(safeChatGptAccountPreview(account), {
    username: "u***@example.com",
    passwordMasked: "***",
    totpSecretMasked: "***"
  });
});

test("redacts ChatGPT sensitive fields recursively", () => {
  assert.deepEqual(redactChatGptSensitive({
    username: "user@example.com",
    password: "pass123",
    nested: { totpSecret: testSecret, totpCode: "123456", cookie: "abc" }
  }), {
    username: "u***@example.com",
    password: "***",
    nested: { totpSecret: "***", totpCode: "***", cookie: "***" }
  });
});

test("TOTP generation returns 6 digits for known test secret", () => {
  assert.match(generateTotpCode(testSecret, 0), /^\d{6}$/);
});

test("test.txt and secrets files are ignored", async () => {
  const gitignore = await readFile(".gitignore", "utf8");
  assert.match(gitignore, /^test\.txt$/m);
  assert.match(gitignore, /^\*\.secrets\.txt$/m);
  assert.match(gitignore, /^\*\.credentials\.txt$/m);
});
