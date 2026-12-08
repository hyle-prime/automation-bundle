import { app, safeStorage } from "electron";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { createHash } from "node:crypto";

// Electron may initialize Local State while the first filesystem await is
// pending. Select the isolated profile synchronously, before yielding.
const selectedProfile = process.env.SAF_MIGRATION_TEMP_ROOT || mkdtempSync(join(tmpdir(), "automation-bundle-safe-storage-"));
app.setPath("userData", selectedProfile);
app.setPath("sessionData", selectedProfile);

function fail(message) {
  throw new Error(message);
}

function requireObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object.`);
  return value;
}

function decryptSecret(value) {
  if (!value) return undefined;
  if (typeof value !== "string") fail("Encrypted settings secret must be a string.");
  if (!safeStorage.isEncryptionAvailable()) fail("Windows credential encryption is unavailable.");
  return safeStorage.decryptString(Buffer.from(value, "base64"));
}

function encryptSecret(value) {
  if (!value) return undefined;
  if (typeof value !== "string") fail("Imported settings secret must be a string.");
  if (!safeStorage.isEncryptionAvailable()) fail("Windows credential encryption is unavailable.");
  return safeStorage.encryptString(value).toString("base64");
}

const studentFiles = { oauthClient: "oauth-client.enc", gmailToken: "gmail-token.enc" };
let profileState;

async function optionalBytes(path) {
  try { return await readFile(path); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

function sameBytes(left, right) {
  return left === undefined ? right === undefined : right !== undefined && left.equals(right);
}

function snapshotDigest(bytes) {
  return bytes === undefined ? "absent" : `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function prepareProfile(settingsPath, isolatedUserData, mode) {
  const path = join(dirname(settingsPath), "Local State");
  const original = await optionalBytes(path);
  const state = original ? requireObject(JSON.parse(original.toString("utf8")), "Profile Local State") : {};
  if (mode === "import") await assertProfileUnlocked(path);
  if (original) await writeFile(join(isolatedUserData, "Local State"), original, { mode: 0o600 });
  profileState = { path, original, state, isolatedUserData };
}

async function assertProfileUnlocked(localStatePath) {
  const path = join(dirname(localStatePath), "lockfile");
  if (await optionalBytes(path) === undefined) return;
  // Chromium's lockfile can survive shutdown. Test its exclusive OS handle,
  // rather than confusing a stale file with a running Operator.
  const command = "$ErrorActionPreference='Stop'; try { $f=[IO.File]::Open($env:SAF_PROFILE_LOCK_PATH,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); $f.Dispose(); exit 0 } catch { exit 1 }";
  try {
    await promisify(execFile)(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", command], { env: { ...process.env, SAF_PROFILE_LOCK_PATH: path }, windowsHide: true });
  } catch { fail("Profile lock is held or cannot be checked; close Operator and retry credential import."); }
}

async function profileKeyEntry() {
  const { path, original, state, isolatedUserData } = profileState;
  if (!sameBytes(original, await optionalBytes(path))) fail("Profile Local State changed during migration; retry with Operator closed.");
  if (state.os_crypt?.encrypted_key) return undefined;
  // Force key initialization, then wait for Chromium's pref store to persist it
  // in the isolated profile. Never generate or substitute a key ourselves.
  let generated;
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = await optionalBytes(join(isolatedUserData, "Local State"));
    if (bytes) generated = JSON.parse(bytes.toString("utf8"));
    if (generated?.os_crypt?.encrypted_key) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!generated?.os_crypt?.encrypted_key) fail("Chromium did not persist its credential key; no destination state was changed.");
  const merged = { ...state, os_crypt: { ...(state.os_crypt || {}), encrypted_key: generated.os_crypt.encrypted_key } };
  return [path, Buffer.from(`${JSON.stringify(merged, null, 2)}\n`), original];
}

async function exportStudentSecrets(settingsPath) {
  const result = {};
  for (const [name, file] of Object.entries(studentFiles)) {
    let bytes;
    try { bytes = await readFile(join(dirname(settingsPath), "student-verification", file)); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    try {
      if (!safeStorage.isEncryptionAvailable()) fail("Windows credential encryption is unavailable.");
      result[name] = safeStorage.decryptString(bytes);
    } catch { fail(`Could not decrypt Student ${name}; transfer was not created.`); }
    finally { bytes.fill(0); }
  }
  return result;
}

// Stage every encrypted output before replacing any existing state. If a write
// fails, restore all files already committed; never report partial import as OK.
async function writeStateFiles(entries) {
  const pending = [];
  const committed = [];
  try {
    for (const [path, bytes, expected] of entries) {
      await mkdir(dirname(path), { recursive: true });
      let previous;
      try { previous = await readFile(path); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const temporary = `${path}.migration-${process.pid}-${Date.now()}.tmp`;
      if (path === profileState?.path && !sameBytes(previous, expected)) fail("Profile Local State changed during migration.");
      pending.push({ path, temporary, previous, bytes });
      await writeFile(temporary, bytes, { mode: 0o600 });
    }
    for (const entry of pending) {
      await assertProfileUnlocked(profileState.path);
      if (!sameBytes(entry.previous, await optionalBytes(entry.path))) fail("Destination state changed during migration.");
      if (!sameBytes(profileState.original, await optionalBytes(profileState.path)) && !committed.some(item => item.path === profileState.path)) fail("Profile Local State changed during migration.");
      if (entry.previous === undefined) {
        // A concurrently created file must never be overwritten.
        await link(entry.temporary, entry.path);
      } else {
        await rename(entry.temporary, entry.path);
      }
      committed.push(entry);
    }
    const localEntry = committed.find(entry => entry.path === profileState.path);
    if (!sameBytes(localEntry?.bytes ?? profileState.original, await optionalBytes(profileState.path))) fail("Profile Local State changed during migration.");
  } catch {
    let rollbackFailed = false;
    for (const entry of committed.reverse()) {
      try {
        if (!sameBytes(entry.bytes, await optionalBytes(entry.path))) { rollbackFailed = true; continue; }
        if (entry.previous) await writeFile(entry.path, entry.previous, { mode: 0o600 });
        else await rm(entry.path, { force: true });
      } catch { rollbackFailed = true; }
    }
    fail(rollbackFailed ? "Credential import failed and rollback was incomplete; restore the installation backup before retrying." : "Credential import failed; existing state was preserved.");
  } finally {
    for (const entry of pending) {
      await rm(entry.temporary, { force: true }).catch(() => undefined);
      entry.previous?.fill(0);
    }
    for (const [, bytes] of entries) bytes.fill(0);
  }
}

async function readStdin() {
  const encoded = process.env.SAF_MIGRATION_SETTINGS_JSON;
  delete process.env.SAF_MIGRATION_SETTINGS_JSON;
  if (encoded) return Buffer.from(encoded, "base64").toString("utf8");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function exportSettings(settingsPath) {
  const state = requireObject(JSON.parse(await readFile(settingsPath, "utf8")), "Stored settings");
  const settings = state.settings && typeof state.settings === "object" && !Array.isArray(state.settings)
    ? state.settings
    : state;
  const result = {
    schemaVersion: 1,
    settings,
    secrets: {
      novProxyApiKey: decryptSecret(state.encryptedNovProxyApiKey),
      cliproxyApiKey: decryptSecret(state.encryptedCliproxyApiKey)
    },
    studentSecrets: await exportStudentSecrets(settingsPath)
  };
  return JSON.stringify(result);
}

async function importSettings(settingsPath) {
  const imported = requireObject(JSON.parse(await readStdin()), "Imported settings");
  if (imported.schemaVersion !== 1) fail("Imported settings schema is unsupported.");
  const settings = requireObject(imported.settings, "Imported runtime settings");
  const secrets = requireObject(imported.secrets || {}, "Imported settings secrets");
  const studentSecrets = requireObject(imported.studentSecrets || {}, "Imported Student secrets");
  const state = {
    version: 3,
    settings,
    encryptedNovProxyApiKey: encryptSecret(secrets.novProxyApiKey),
    encryptedCliproxyApiKey: encryptSecret(secrets.cliproxyApiKey)
  };
  const entries = [[settingsPath, Buffer.from(`${JSON.stringify(state, null, 2)}\n`)]];
  for (const [name, file] of Object.entries(studentFiles)) {
    if (studentSecrets[name] === undefined) continue;
    if (typeof studentSecrets[name] !== "string" || !studentSecrets[name]) fail(`Imported Student ${name} must be a nonempty string.`);
    if (!safeStorage.isEncryptionAvailable()) fail("Windows credential encryption is unavailable.");
    entries.push([join(dirname(settingsPath), "student-verification", file), safeStorage.encryptString(studentSecrets[name])]);
  }
  const keyEntry = await profileKeyEntry();
  if (keyEntry) entries.unshift(keyEntry);
  await writeStateFiles(entries);
  return JSON.stringify({ ok: true });
}

async function writeStream(stream, value) {
  await new Promise((resolve, reject) => {
    stream.write(value, (error) => error ? reject(error) : resolve());
  });
}

async function main() {
  const mode = process.argv[2];
  const settingsPath = process.argv[3];
  const internalMode = process.argv[4];
  if (!settingsPath || (mode !== "export" && mode !== "import")) {
    fail("Usage: electron-settings-migration.mjs <export|import> <settings-path>");
  }

  const configuredTempRoot = process.env.SAF_MIGRATION_TEMP_ROOT;
  delete process.env.SAF_MIGRATION_TEMP_ROOT;
  const isolatedUserData = configuredTempRoot || selectedProfile;
  await mkdir(isolatedUserData, { recursive: true });
  if (!internalMode) {
    await prepareProfile(settingsPath, isolatedUserData, mode);
    const childEnv = { ...process.env, SAF_MIGRATION_TEMP_ROOT: isolatedUserData, SAF_MIGRATION_PROFILE_SNAPSHOT: snapshotDigest(profileState.original) };
    const execute = promisify(execFile);
    const script = fileURLToPath(import.meta.url);
    if (mode === "import" && !profileState.state.os_crypt?.encrypted_key) {
      const initEnv = { ...childEnv };
      delete initEnv.SAF_MIGRATION_SETTINGS_JSON;
      await execute(process.execPath, [script, mode, settingsPath, "initialize"], { env: initEnv, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    }
    const { stdout } = await execute(process.execPath, [script, mode, settingsPath, "worker"], { env: childEnv, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    await writeStream(process.stdout, stdout);
    app.exit(0);
    return;
  }
  // The coordinator seeded this isolated profile before starting this process,
  // so Chromium loads the intended key when initializing its pref store.
  const path = join(dirname(settingsPath), "Local State");
  const original = await optionalBytes(path);
  const expectedSnapshot = process.env.SAF_MIGRATION_PROFILE_SNAPSHOT;
  delete process.env.SAF_MIGRATION_PROFILE_SNAPSHOT;
  if (!expectedSnapshot || expectedSnapshot !== snapshotDigest(original)) {
    fail("Profile Local State changed after isolation was prepared; no credentials were imported.");
  }
  const state = original ? requireObject(JSON.parse(original.toString("utf8")), "Profile Local State") : {};
  profileState = { path, original, state, isolatedUserData };
  app.setPath("userData", isolatedUserData);
  if (internalMode === "initialize") {
    await app.whenReady();
    safeStorage.encryptString("migration-key-initialization");
    app.quit();
    return;
  }
  let output;
  try {
    await app.whenReady();
    output = mode === "export"
      ? await exportSettings(settingsPath)
      : await importSettings(settingsPath);
  } finally {
    // The parent PowerShell process removes this directory after Electron has
    // fully exited and released its cache handles.
  }
  await writeStream(process.stdout, output);
  app.exit(0);
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  await writeStream(process.stderr, message).catch(() => undefined);
  app.exit(1);
});
