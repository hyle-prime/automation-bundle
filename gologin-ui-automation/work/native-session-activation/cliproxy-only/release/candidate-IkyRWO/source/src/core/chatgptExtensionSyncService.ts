import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const CHATGPT_EXTENSION_NAME = "ChatGPT Login Helper";

const CHATGPT_EXTENSION_FILES = [
  "manifest.json",
  "noi-autoconnect-20261217-r2.js", "noi-free-worker.js",
  "noi-bootstrap.html", "noi-bootstrap.js", "noi-bootstrap-worker.js",
  "noi-proxy-worker-api.js", "noi-auto-offer-rotation.js",
  "noi-status/index.html",
  "noi-status/ready.js",
  "noi-status/view.js",
  "noi-status/view.css",
  "input_diagnostic.js",
  "content.js",
  "service_worker.js",
  "service_worker_20261008.js",
  "service_worker_20261008_dom_guard.js",
  "service_worker_20261012_formless_school_rebind.js",
  "service_worker_20261017_public_pointer_focus.js",
  "service_worker_20261017_click_pointer_focus.js",
  "service_worker_20261017_bootstrap_tab_ready.js",
  "service_worker_20261017_shared_click_lease.js",
  "service_worker_20261130_native_pipeline.js",
  "service_worker_20261216_account_binding.js",
  "native_bridge_client.js",
  "trusted_input.js",
  "extension_adapter.js",
  "student_pdf_native_adapter.js",
  "student_workflow.js",
  "student_content.js",
  "student_observer.js",
  "student_popup.html",
  "student_popup.js",
  "README.md"
] as const;

export interface ChatGptExtensionSyncTarget {
  path: string;
  status: "copied" | "already_current" | "failed";
  version?: string;
  buildId?: string;
  error?: string;
}

export interface ChatGptExtensionSyncResult {
  sourcePath: string;
  sourceVersion?: string;
  sourceBuildId?: string;
  userExtensionsPath: string;
  targets: ChatGptExtensionSyncTarget[];
}

export const GPM_CHATGPT_HELPER_EXTENSION_ID = "mkgohmbhiedjbkcaakpmfkpoffonapeb";

// Legacy GPM loads this bundled extension through its documented start args.
// This checks source availability only; a bound helper event verifies runtime.
export async function prepareGpmLegacyHelper(options: {
  cwd?: string;
  expectedBuildId?: string;
} = {}): Promise<ChatGptExtensionSyncTarget> {
  const path = extensionSourcePath(options.cwd);
  if (/["\r\n,]/.test(path)) throw new Error("GPM helper path contains unsupported launch argument characters.");
  const info = await readExtensionInfo(path);
  if (info?.name !== CHATGPT_EXTENSION_NAME || !info.contentHash) {
    throw new Error("Bundled ChatGPT Login Helper is missing or incomplete.");
  }
  if (options.expectedBuildId && info.buildId !== options.expectedBuildId) {
    throw new Error("ChatGPT Login Helper changed while Operator was running. Restart Operator before starting profiles.");
  }
  return { path, status: "already_current", version: info.version, buildId: info.buildId };
}

function extensionSourcePath(cwd = process.cwd()): string {
  const bundleName = "chatgpt-login-helper";
  const candidates = [resolve(cwd, "extensions", bundleName)];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath) {
    candidates.push(
      join(resourcesPath, "app.asar", "extensions", bundleName),
      join(resourcesPath, "app", "extensions", bundleName),
      join(resourcesPath, "..", "extensions", bundleName),
      join(resourcesPath, "extensions", bundleName)
    );
  }
  const execDirectory = dirname(process.execPath);
  candidates.push(
    join(execDirectory, "extensions", bundleName),
    join(execDirectory, "..", "extensions", bundleName),
    join(execDirectory, "..", "app", "extensions", bundleName)
  );
  // Packaged/portable launches change the working directory (and may run
  // from an asar), so probe the app's bundled copies before giving up.
  return candidates.find((candidate) => existsSync(join(candidate, "manifest.json"))) ?? candidates[0]!;
}

function userExtensionsPath(userProfile = process.env.USERPROFILE || process.env.HOME || ""): string {
  if (!userProfile) throw new Error("USERPROFILE/HOME is unavailable; cannot locate GoLogin user extensions.");
  return resolve(userProfile, ".gologin", "extensions", "user-extensions");
}

function extractBuildId(content: string): string | undefined {
  return content.match(/HELPER_VERSION\s*=\s*"([^"]+)"/)?.[1];
}

async function extensionContentHash(path: string): Promise<string> {
  const hash = createHash("sha256");
  // Read bounded groups concurrently and preserve the canonical hash order.
  for (let i = 0; i < CHATGPT_EXTENSION_FILES.length; i += 4) {
    const files = CHATGPT_EXTENSION_FILES.slice(i, i + 4);
    const contents = await Promise.all(files.map(file => readFile(join(path, file))));
    files.forEach((file, index) => {
      hash.update(file);
      hash.update(contents[index]!);
    });
  }
  return hash.digest("hex");
}

interface ExtensionInfo {
  name?: string;
  key?: string;
  version?: string;
  buildId?: string;
  contentHash?: string;
}

async function readExtensionInfo(path: string, helperOnly = false): Promise<ExtensionInfo | null> {
  try {
    const manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8")) as {
      name?: unknown;
      key?: unknown;
      version?: unknown;
    };
    if (helperOnly && manifest.name !== CHATGPT_EXTENSION_NAME) return null;
    const content = await readFile(join(path, "content.js"), "utf8").catch(() => "");
    return {
      name: typeof manifest.name === "string" ? manifest.name : undefined,
      key: typeof manifest.key === "string" ? manifest.key : undefined,
      version: typeof manifest.version === "string" ? manifest.version : undefined,
      buildId: extractBuildId(content),
      // An older installed copy can lack files introduced by this upgrade.
      // Keep its manifest identity so it is synchronized, not misclassified
      // as an absent extension. A missing hash can never count as current.
      contentHash: await extensionContentHash(path).catch(() => undefined)
    };
  } catch {
    return null;
  }
}

function isPathWithin(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot));
}

function validateGpmProfilePath(profilePath: string): void {
  if (
    !profilePath
    || isAbsolute(profilePath)
    || profilePath === "."
    || profilePath === ".."
    || /[<>:"/\\|?*\u0000-\u001f]/.test(profilePath)
    || /[. ]$/.test(profilePath)
  ) {
    throw new Error("GPM profile path must be a safe single relative folder segment.");
  }
}

async function readGpmProfileSavePath(settingsPath: string): Promise<string | undefined> {
  let settingsContent: string;
  try {
    settingsContent = await readFile(settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Unable to read GPM settings at ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let settings: unknown;
  try {
    settings = JSON.parse(settingsContent.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`GPM settings at ${settingsPath} are not valid JSON.`);
  }
  const profileSavePath = settings && typeof settings === "object"
    ? (settings as { ProfileSavePath?: unknown }).ProfileSavePath
    : undefined;
  if (typeof profileSavePath !== "string" || !profileSavePath.trim()) {
    throw new Error(`GPM settings at ${settingsPath} do not contain a valid ProfileSavePath.`);
  }
  if (!isAbsolute(profileSavePath)) {
    throw new Error("GPM ProfileSavePath must be absolute.");
  }
  return resolve(profileSavePath);
}

function isCurrent(
  info: { version?: string; buildId?: string; contentHash?: string } | null,
  source: { version?: string; buildId?: string; contentHash?: string }
): boolean {
  return Boolean(info?.contentHash && info.contentHash === source.contentHash);
}

async function atomicSyncExtension(sourcePath: string, targetPath: string, sourceHash: string): Promise<void> {
  const parent = dirname(targetPath);
  const temporaryPath = await mkdtemp(join(parent, `.${targetPath.split(/[\\/]/).pop()}.gla-sync-`));
  const backupPath = join(parent, `.${targetPath.split(/[\\/]/).pop()}.gla-backup-${randomUUID()}`);
  let targetMoved = false;
  let installed = false;
  let preserveStage = false;
  try {
    // Managed files are replaced below; clone only target-local files and folders.
    await cp(targetPath, temporaryPath, {
      recursive: true,
      force: false,
      errorOnExist: false,
      filter: (path) => !CHATGPT_EXTENSION_FILES.some((file) => relative(targetPath, path).replace(/\\/g, "/") === file)
    });
    for (const file of CHATGPT_EXTENSION_FILES) {
      await mkdir(dirname(join(temporaryPath, file)), { recursive: true });
      await copyFile(join(sourcePath, file), join(temporaryPath, file));
    }
    // Compare copied bytes with the source verified at the start of this run.
    // A source edit during copying must fail before replacing the target.
    const temporaryHash = await extensionContentHash(temporaryPath);
    if (sourceHash !== temporaryHash) throw new Error("Extension checksum mismatch before atomic swap.");
    await rename(targetPath, backupPath);
    targetMoved = true;
    await rename(temporaryPath, targetPath);
    installed = true;
    const installedHash = await extensionContentHash(targetPath);
    if (installedHash !== sourceHash) throw new Error("Extension checksum mismatch after atomic swap.");
    // Cleanup may partially erase the backup. Commit before touching it.
    targetMoved = false;
    await rm(backupPath, { recursive: true, force: true });
  } catch (error) {
    if (targetMoved) {
      try {
        // Never remove a directory created by another writer after a failed install.
        if (installed) await rename(targetPath, temporaryPath);
        const occupied = await lstat(targetPath).catch((failure: NodeJS.ErrnoException) => {
          if (failure.code !== "ENOENT") throw failure;
          return undefined;
        });
        if (occupied) throw new Error("Extension directory occupied during recovery.");
        await rename(backupPath, targetPath);
      } catch (rollbackError) {
        preserveStage = true;
        throw new AggregateError([error, rollbackError], "Extension rollback incomplete. Inspect retained recovery directories.");
      }
    }
    throw error;
  } finally {
    if (!preserveStage && (!installed || targetMoved)) {
      await rm(temporaryPath, { recursive: true, force: true });
    }
  }
}

export async function syncChatGptExtensionToGpmLegacyProfile(options: {
  profilePath: string;
  helperExtensionPath?: string;
  settingsPath?: string;
  expectedBuildId?: string;
  cwd?: string;
}): Promise<ChatGptExtensionSyncTarget | undefined> {
  validateGpmProfilePath(options.profilePath);
  const cwd = options.cwd ?? process.cwd();
  const settingsPath = options.settingsPath ?? resolve(homedir(), "Documents", "GPMLogin", "setting.dat");
  const profileSavePath = await readGpmProfileSavePath(settingsPath);
  if (!profileSavePath) return undefined;

  const targetPath = resolve(
    profileSavePath,
    options.profilePath,
    "Default",
    "GPMSoft",
    "Extensions",
    "chatgpt-login-helper"
  );
  if (!isPathWithin(profileSavePath, targetPath)) {
    throw new Error("Resolved GPM helper target escapes the configured ProfileSavePath.");
  }

  let targetStats: Awaited<ReturnType<typeof lstat>>;
  try {
    targetStats = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!targetStats.isDirectory() || targetStats.isSymbolicLink()) {
    throw new Error("Configured GPM helper target is not a safe extension directory.");
  }
  const [realProfileSavePath, realTargetPath] = await Promise.all([
    realpath(profileSavePath),
    realpath(targetPath)
  ]);
  if (!isPathWithin(realProfileSavePath, realTargetPath)) {
    throw new Error("Resolved GPM helper target escapes the configured ProfileSavePath.");
  }

  const sourcePath = options.helperExtensionPath
    ? resolve(cwd, options.helperExtensionPath)
    : extensionSourcePath(cwd);
  const [sourceInfo, targetInfo] = await Promise.all([
    readExtensionInfo(sourcePath),
    readExtensionInfo(targetPath)
  ]);
  if (sourceInfo?.name !== CHATGPT_EXTENSION_NAME || !sourceInfo.contentHash) {
    throw new Error(`Source extension manifest is not a complete ${CHATGPT_EXTENSION_NAME}.`);
  }
  if (options.expectedBuildId && sourceInfo.buildId !== options.expectedBuildId) {
    throw Object.assign(
      new Error("ChatGPT Login Helper changed while Operator was running. Restart Operator before starting profiles."),
      { code: "CHATGPT_EXTENSION_RUNTIME_RESTART_REQUIRED" }
    );
  }
  if (
    targetInfo?.name !== CHATGPT_EXTENSION_NAME
    || (sourceInfo.key !== undefined && targetInfo.key !== sourceInfo.key)
  ) {
    throw new Error("The per-profile GPM helper directory has a different manifest identity.");
  }
  if (isCurrent(targetInfo, sourceInfo)) {
    return { path: targetPath, status: "already_current", version: targetInfo.version, buildId: targetInfo.buildId };
  }

  await atomicSyncExtension(sourcePath, targetPath, sourceInfo.contentHash);
  return { path: targetPath, status: "copied", version: sourceInfo.version, buildId: sourceInfo.buildId };
}

export async function syncChatGptExtensionToGpmGlobal(options: {
  cwd?: string;
  appDataPath?: string;
  expectedBuildId?: string;
} = {}): Promise<ChatGptExtensionSyncTarget> {
  const sourcePath = extensionSourcePath(options.cwd);
  const appDataPath = options.appDataPath ?? process.env.APPDATA;
  if (!appDataPath) throw new Error("APPDATA is unavailable; cannot locate the configured GPM helper extension.");
  const targetPath = resolve(appDataPath, "GPMLoginGlobal", "Extensions", GPM_CHATGPT_HELPER_EXTENSION_ID);
  const [sourceInfo, targetInfo] = await Promise.all([
    readExtensionInfo(sourcePath),
    readExtensionInfo(targetPath)
  ]);
  if (sourceInfo?.name !== CHATGPT_EXTENSION_NAME || !sourceInfo.contentHash) {
    throw new Error(`Source extension manifest is not a complete ${CHATGPT_EXTENSION_NAME}.`);
  }
  if (options.expectedBuildId && sourceInfo.buildId !== options.expectedBuildId) {
    throw Object.assign(
      new Error("ChatGPT Login Helper changed while Operator was running. Restart Operator before starting profiles."),
      { code: "CHATGPT_EXTENSION_RUNTIME_RESTART_REQUIRED" }
    );
  }
  if (targetInfo?.name !== CHATGPT_EXTENSION_NAME) {
    throw new Error("The configured GPM helper extension directory is missing or has a different manifest identity.");
  }
  if (isCurrent(targetInfo, sourceInfo)) {
    return { path: targetPath, status: "already_current", version: targetInfo.version, buildId: targetInfo.buildId };
  }
  try {
    await atomicSyncExtension(sourcePath, targetPath, sourceInfo.contentHash);
    return { path: targetPath, status: "copied", version: sourceInfo.version, buildId: sourceInfo.buildId };
  } catch (error) {
    return {
      path: targetPath,
      status: "failed",
      version: targetInfo.version,
      buildId: targetInfo.buildId,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function syncChatGptExtensionToGoLoginUserExtensions(options: {
  cwd?: string;
  userProfile?: string;
  expectedBuildId?: string;
} = {}): Promise<ChatGptExtensionSyncResult> {
  const sourcePath = extensionSourcePath(options.cwd);
  const userExtensions = userExtensionsPath(options.userProfile);
  const sourceInfo = await readExtensionInfo(sourcePath);
  if (sourceInfo?.name !== CHATGPT_EXTENSION_NAME) {
    throw new Error(`Source extension manifest is not ${CHATGPT_EXTENSION_NAME}.`);
  }
  if (!sourceInfo.contentHash) throw new Error("Source ChatGPT helper extension is incomplete or unreadable.");
  if (options.expectedBuildId && sourceInfo.buildId !== options.expectedBuildId) {
    throw Object.assign(
      new Error("ChatGPT Login Helper changed while Operator was running. Restart Operator before starting profiles."),
      { code: "CHATGPT_EXTENSION_RUNTIME_RESTART_REQUIRED" }
    );
  }

  const entries = await readdir(userExtensions, { withFileTypes: true });
  const targets: ChatGptExtensionSyncTarget[] = [];
  const recoveryNames = new Set<string>();
  const directories = entries.filter((entry) => {
    if (!entry.isDirectory()) return false;
    const match = /^\.(.+)\.gla-(?:sync|backup)-.+$/i.exec(entry.name);
    if (!match) return true;
    if (match[1] !== "." && match[1] !== "..") recoveryNames.add(match[1]!);
    return false;
  });
  // Bound independent discovery reads; keep atomic directory mutations sequential.
  for (let offset = 0; offset < directories.length; offset += 4) {
    const candidates = await Promise.all(directories.slice(offset, offset + 4).map(async (entry) => {
      const targetPath = join(userExtensions, entry.name);
      return { targetPath, targetInfo: await readExtensionInfo(targetPath, true) };
    }));
    for (const { targetPath, targetInfo } of candidates) {
      if (targetInfo?.name !== CHATGPT_EXTENSION_NAME) continue;
      if (isCurrent(targetInfo, sourceInfo)) {
        targets.push({
          path: targetPath,
          status: "already_current",
          version: targetInfo.version,
          buildId: targetInfo.buildId
        });
        continue;
      }

      try {
        await atomicSyncExtension(sourcePath, targetPath, sourceInfo.contentHash);
        targets.push({
          path: targetPath,
          status: "copied",
          version: sourceInfo.version,
          buildId: sourceInfo.buildId
        });
      } catch (error) {
        const afterErrorInfo = await readExtensionInfo(targetPath);
        targets.push({
          path: targetPath,
          status: isCurrent(afterErrorInfo, sourceInfo) ? "already_current" : "failed",
          version: afterErrorInfo?.version,
          buildId: afterErrorInfo?.buildId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  for (const name of recoveryNames) {
    const path = join(userExtensions, name);
    if (!targets.some(target => target.path === path)) {
      targets.push({ path, status: "failed", error: "Helper missing or unreadable. Inspect retained recovery directories." });
    }
  }
  return {
    sourcePath,
    sourceVersion: sourceInfo.version,
    sourceBuildId: sourceInfo.buildId,
    userExtensionsPath: userExtensions,
    targets
  };
}
