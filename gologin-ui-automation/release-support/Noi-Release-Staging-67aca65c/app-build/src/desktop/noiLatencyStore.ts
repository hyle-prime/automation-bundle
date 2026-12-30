import { randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, type Stats
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse } from "node:path";

export interface NoiLatencyResume {
  enabled: boolean;
  peers: Array<{ origin: string; clientId: string; key: string; expires: number }>;
}
export interface NoiLatencyCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

const maxCipher = 65536;
const maxPlain = 8192;
const windows = process.platform === "win32";
const readFailure = "Không đọc được cấu hình ghép nối Nối an toàn.";
const writeFailure = "Không lưu được cấu hình ghép nối Nối an toàn.";

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Reflect.ownKeys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

function checked(value: unknown): NoiLatencyResume {
  if (!exact(value, ["enabled", "peers"]) || typeof value.enabled !== "boolean"
      || !Array.isArray(value.peers) || value.peers.length > 16) throw new Error("Invalid setup");
  const ids = new Set<string>();
  const peers = value.peers.map((peer: unknown) => {
    if (!exact(peer, ["origin", "clientId", "key", "expires"])) throw new Error("Invalid peer");
    const { origin, clientId, key, expires } = peer;
    if (typeof origin !== "string" || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)
        || typeof clientId !== "string" || !/^[a-f0-9]{32}$/.test(clientId) || ids.has(clientId)
        || typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)
        || typeof expires !== "number" || !Number.isSafeInteger(expires)
        || expires < 946684800000 || expires > 4102444800000) throw new Error("Invalid peer");
    ids.add(clientId);
    return { origin, clientId, key, expires };
  });
  if (peers.length !== ids.size) throw new Error("Invalid peers"); // e.g., a sparse array passed to write
  return { enabled: value.enabled, peers };
}

function statIfPresent(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
function samePath(a: string, b: string) {
  return windows ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function assertDir(path: string, isPrivate = false) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(realpathSync(path), path)
      || isPrivate && !windows && (info.mode & 0o077) !== 0) throw new Error("Unsafe directory");
}
function validateDirectory(path: string, create: boolean) {
  const ancestors: string[] = [];
  for (let current=dirname(path); current !== dirname(current); current=dirname(current)) {
    ancestors.push(current);
  }
  for (const folder of ancestors.reverse()) assertDir(folder);
  if (!statIfPresent(path)) {
    if (!create) return false;
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  assertDir(path, true);
  return true;
}

function checkFile(info: Stats) {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size < 1 || info.size > maxCipher
      || !windows && (info.mode & 0o077) !== 0) throw new Error("Unsafe file");
}

export function makeNoiLatencyStore({ file, crypto }: { file: string; crypto: NoiLatencyCrypto }) {
  if (!isAbsolute(file) || normalize(file) !== file || dirname(file) === parse(file).root) throw new Error(readFailure);
  const folder = dirname(file);

  function load(): NoiLatencyResume | null {
    try {
      if (!validateDirectory(folder, false)) return null;
      const entry = statIfPresent(file);
      if (!entry) return null;
      checkFile(entry);
      if (!crypto.isEncryptionAvailable()) throw new Error("Key unavailable");
      const fd = openSync(file, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW ?? 0));
      try {
        const openEntry = fstatSync(fd);
        checkFile(openEntry);
        if (openEntry.ino !== entry.ino || openEntry.dev !== entry.dev) throw new Error("Changed file");
        const data = Buffer.alloc(maxCipher + 1);
        let size = 0;
        while (size < data.length) {
          const n = readSync(fd, data, size, data.length - size, null);
          if (!n) break;
          size += n;
        }
        if (size !== openEntry.size || size > maxCipher) throw new Error("Changed file");
        const plain = crypto.decryptString(data.subarray(0, size));
        if (typeof plain !== "string" || Buffer.byteLength(plain) > maxPlain) throw new Error("Invalid plaintext size");
        return checked(JSON.parse(plain) as unknown);
      } finally { closeSync(fd); }
    } catch { throw new Error(readFailure); }
  }

  function write(value: NoiLatencyResume): void {
    let temporary: string | undefined;
    try {
      const plain = JSON.stringify(checked(value));
      if (Buffer.byteLength(plain) > maxPlain || !crypto.isEncryptionAvailable()) throw new Error("Encryption unavailable");
      const encrypted = crypto.encryptString(plain);
      if (!Buffer.isBuffer(encrypted) || encrypted.length < 1 || encrypted.length > maxCipher) throw new Error("Invalid ciphertext");
      validateDirectory(folder, true);
      const prior = statIfPresent(file);
      if (prior) checkFile(prior);
      const candidate = join(folder, "." + basename(file) + "." + randomBytes(16).toString("hex") + ".tmp");
      const fd = openSync(candidate, "wx", 0o600);
      temporary = candidate;
      try { writeFileSync(fd, encrypted); fsyncSync(fd); }
      finally { closeSync(fd); }
      assertDir(folder, true);
      const after = statIfPresent(file);
      if (after) checkFile(after);
      if (after?.ino !== prior?.ino || after?.dev !== prior?.dev) throw new Error("Changed file");
      renameSync(temporary, file);
      temporary = undefined;
      // Windows does not support opening a directory for fsync. The temporary
      // contents are already flushed; on POSIX additionally flush the rename.
      if (!windows) {
        const dir = openSync(folder, constants.O_RDONLY);
        try { fsyncSync(dir); } finally { closeSync(dir); }
      }
    } catch {
      if (temporary) { try { unlinkSync(temporary); } catch { /* no plaintext was ever written */ } }
      throw new Error(writeFailure);
    }
  }

  return { load, write };
}
