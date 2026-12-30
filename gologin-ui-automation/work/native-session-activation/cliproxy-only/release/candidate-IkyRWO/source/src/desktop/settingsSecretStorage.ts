export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export function encryptSettingsSecret(value: string | undefined, storage: SafeStorageAdapter): string | undefined {
  if (!value) return undefined;
  if (!storage.isEncryptionAvailable()) {
    throw new Error("OS credential encryption is unavailable; refusing to store a secret as plaintext.");
  }
  return storage.encryptString(value).toString("base64");
}

export function decryptSettingsSecret(value: string | undefined, storage: SafeStorageAdapter): string | undefined {
  return value ? storage.decryptString(Buffer.from(value, "base64")) : undefined;
}
