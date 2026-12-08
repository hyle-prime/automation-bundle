import assert from "node:assert/strict";
import test from "node:test";
import { decryptSettingsSecret, encryptSettingsSecret, type SafeStorageAdapter } from "./desktop/settingsSecretStorage.js";

const storage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`protected:${value}`, "utf8"),
  decryptString: (value) => value.toString("utf8").replace(/^protected:/, "")
};

test("settings secret migration preserves the key without persisting plaintext", () => {
  const plaintext = "test-api-key";
  const encrypted = encryptSettingsSecret(plaintext, storage)!;
  assert.doesNotMatch(encrypted, /test-api-key/);
  assert.equal(decryptSettingsSecret(encrypted, storage), plaintext);
  assert.throws(
    () => encryptSettingsSecret(plaintext, { ...storage, isEncryptionAvailable: () => false }),
    /refusing to store a secret as plaintext/
  );
});
