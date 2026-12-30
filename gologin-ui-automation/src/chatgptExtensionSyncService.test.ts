import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GPM_CHATGPT_HELPER_EXTENSION_ID, prepareGpmLegacyHelper, syncChatGptExtensionToGoLoginUserExtensions, syncChatGptExtensionToGpmGlobal, syncChatGptExtensionToGpmLegacyProfile } from "./core/chatgptExtensionSyncService.js";

async function writeExtension(path: string, serviceWorker: string, diagnostic = "diagnostic", key?: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "manifest.json"), JSON.stringify({ name: "ChatGPT Login Helper", version: "1.0.0", background: { service_worker: "noi-autoconnect-20261217-r2.js" }, ...(key ? { key } : {}) }));
  await writeFile(join(path, "input_diagnostic.js"), diagnostic);
  await writeFile(join(path, "content.js"), 'const HELPER_VERSION = "test-build";');
  await writeFile(join(path, "service_worker.js"), serviceWorker);
  await writeFile(join(path, "service_worker_20261008.js"), `entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261008_dom_guard.js"), `dom-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261012_formless_school_rebind.js"), `formless-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261017_public_pointer_focus.js"), `focus-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261017_click_pointer_focus.js"), `click-focus-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261017_bootstrap_tab_ready.js"), `bootstrap-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261017_shared_click_lease.js"), `lease-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261130_native_pipeline.js"), `pipeline-entry:${serviceWorker}`);
  await writeFile(join(path, "service_worker_20261216_account_binding.js"), `account-binding-entry:${serviceWorker}`);
  await writeFile(join(path, "native_bridge_client.js"), `native-client:${serviceWorker}`);
  await writeFile(join(path, "trusted_input.js"), `trusted:${serviceWorker}`);
  for (const name of ["extension_adapter.js", "student_pdf_native_adapter.js", "student_workflow.js", "student_content.js", "student_observer.js", "student_popup.html", "student_popup.js"]) await writeFile(join(path, name), `student:${name}:${serviceWorker}`);
  await writeFile(join(path, "README.md"), "readme");
  await mkdir(join(path, "noi-status"), { recursive: true });
  for (const name of ["noi-autoconnect-20261217-r2.js", "noi-free-worker.js", "noi-bootstrap.html", "noi-bootstrap.js", "noi-bootstrap-worker.js", "noi-proxy-worker-api.js", "noi-auto-offer-rotation.js", "noi-status/index.html", "noi-status/ready.js", "noi-status/view.js", "noi-status/view.css"]) await writeFile(join(path, name), `noi:${name}:${serviceWorker}`);
}

test("legacy helper preparation validates bundle and runtime without installing into another GPM", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-legacy-helper-"));
  const source = join(directory, "extensions", "chatgpt-login-helper");
  try {
    await assert.rejects(prepareGpmLegacyHelper({ cwd: directory }), /missing or incomplete/);
    await writeExtension(source, "worker");
    const ready = await prepareGpmLegacyHelper({ cwd: directory, expectedBuildId: "test-build" });
    assert.equal(ready.path, source);
    assert.equal(ready.version, "1.0.0");
    await assert.rejects(prepareGpmLegacyHelper({ cwd: directory, expectedBuildId: "old-build" }), /Restart Operator/);
    await assert.rejects(prepareGpmLegacyHelper({ cwd: join(directory, "comma,path") }), /unsupported launch/);
    await rm(join(source, "service_worker.js"));
    await assert.rejects(prepareGpmLegacyHelper({ cwd: directory }), /missing or incomplete/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("extension sync detects mixed builds and swaps all required files atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-sync-"));
  const project = join(directory, "project");
  const userProfile = join(directory, "user");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const targetParent = join(userProfile, ".gologin", "extensions", "user-extensions");
  const target = join(targetParent, "extension-id");
  try {
    await writeExtension(source, "source-worker", "source-diagnostic");
    await writeExtension(target, "mixed-old-worker", "old-diagnostic");
    await writeFile(join(target, "preserved.local"), "keep-me");
    await writeFile(join(target, "noi-status", "profile.local"), "nested-keep-me");
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: project, userProfile });
    assert.equal(result.targets[0]?.status, "copied");
    assert.equal(await readFile(join(target, "input_diagnostic.js"), "utf8"), "source-diagnostic");
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "source-worker");
    assert.equal(await readFile(join(target, "service_worker_20261008_dom_guard.js"), "utf8"), "dom-entry:source-worker");
    assert.equal(await readFile(join(target, "service_worker_20261012_formless_school_rebind.js"), "utf8"), "formless-entry:source-worker");
    assert.equal(await readFile(join(target, "service_worker_20261017_public_pointer_focus.js"), "utf8"), "focus-entry:source-worker");
    assert.equal(await readFile(join(target, "trusted_input.js"), "utf8"), "trusted:source-worker");
    assert.equal(await readFile(join(target, "preserved.local"), "utf8"), "keep-me");
    assert.equal(await readFile(join(target, "noi-status", "profile.local"), "utf8"), "nested-keep-me");
    assert.equal(await readFile(join(target, "noi-free-worker.js"), "utf8"), "noi:noi-free-worker.js:source-worker");
    assert.equal(await readFile(join(target, "noi-autoconnect-20261217-r2.js"), "utf8"), "noi:noi-autoconnect-20261217-r2.js:source-worker");
    assert.equal(await readFile(join(target, "noi-status", "ready.js"), "utf8"), "noi:noi-status/ready.js:source-worker");
    assert.equal((await readdir(targetParent)).some((name) => name.includes(".gla-sync-") || name.includes(".gla-backup-")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("extension sync refuses runtime drift before mutating installed copies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-runtime-drift-"));
  const project = join(directory, "project");
  const userProfile = join(directory, "user");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const targetParent = join(userProfile, ".gologin", "extensions", "user-extensions");
  const target = join(targetParent, "extension-id");
  try {
    await writeExtension(source, "source-worker");
    await writeExtension(target, "installed-worker");
    await assert.rejects(
      syncChatGptExtensionToGoLoginUserExtensions({
        cwd: project,
        userProfile,
        expectedBuildId: "different-runtime-build"
      }),
      (error: unknown) => Boolean(
        error
        && typeof error === "object"
        && "code" in error
        && error.code === "CHATGPT_EXTENSION_RUNTIME_RESTART_REQUIRED"
      )
    );
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "installed-worker");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("extension sync upgrades a legacy installed copy missing required transport and worker-loader files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-legacy-upgrade-"));
  const project = join(directory, "project");
  const userProfile = join(directory, "user");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const target = join(userProfile, ".gologin", "extensions", "user-extensions", "legacy-extension");
  try {
    await writeExtension(source, "new-worker");
    await writeExtension(target, "legacy-worker");
    await rm(join(target, "trusted_input.js"));
    await rm(join(target, "noi-status"), { recursive: true });
    await rm(join(target, "service_worker_20261012_formless_school_rebind.js"));
    await writeFile(join(target, "preserved.local"), "keep-me");
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: project, userProfile, expectedBuildId: "test-build" });
    assert.equal(result.targets.length, 1);
    assert.equal(result.targets[0]?.status, "copied");
    assert.equal(await readFile(join(target, "trusted_input.js"), "utf8"), "trusted:new-worker");
    assert.equal(await readFile(join(target, "service_worker_20261012_formless_school_rebind.js"), "utf8"), "formless-entry:new-worker");
    assert.equal(await readFile(join(target, "preserved.local"), "utf8"), "keep-me");
    const again = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: project, userProfile });
    assert.equal(again.targets[0]?.status, "already_current");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("extension sync rejects a source missing the manifest worker loader without mutating the target", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-missing-loader-"));
  const project = join(directory, "project");
  const userProfile = join(directory, "user");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const target = join(userProfile, ".gologin", "extensions", "user-extensions", "extension-id");
  try {
    await writeExtension(source, "source-worker");
    await writeExtension(target, "installed-worker");
    await rm(join(source, "service_worker_20261012_formless_school_rebind.js"));
    await assert.rejects(
      syncChatGptExtensionToGoLoginUserExtensions({ cwd: project, userProfile }),
      /incomplete or unreadable/
    );
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "installed-worker");
    assert.equal(await readFile(join(target, "service_worker_20261012_formless_school_rebind.js"), "utf8"), "formless-entry:installed-worker");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GPM helper sync targets only its fixed global extension directory and preserves GPM markers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-gpm-extension-sync-"));
  const project = join(directory, "project");
  const appDataPath = join(directory, "appdata");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const target = join(appDataPath, "GPMLoginGlobal", "Extensions", GPM_CHATGPT_HELPER_EXTENSION_ID);
  try {
    await writeExtension(source, "source-worker");
    await writeExtension(target, "old-worker");
    await writeFile(join(target, "gpm_extension_fixed_id_global"), "fixed-id-marker");
    await writeFile(join(target, "commandline_extension_load_with_store_extension_global"), "load-marker");
    const result = await syncChatGptExtensionToGpmGlobal({ cwd: project, appDataPath, expectedBuildId: "test-build" });
    assert.equal(result.status, "copied");
    assert.equal(result.path, target);
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "source-worker");
    assert.equal(await readFile(join(target, "gpm_extension_fixed_id_global"), "utf8"), "fixed-id-marker");
    assert.equal(await readFile(join(target, "commandline_extension_load_with_store_extension_global"), "utf8"), "load-marker");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy GPM profile sync upgrades the persisted helper and preserves profile-local metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-gpm-profile-sync-"));
  const project = join(directory, "project");
  const profileRoot = join(directory, "profiles");
  const settingsPath = join(directory, "setting.dat");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const target = join(profileRoot, "qkdP3qmear-05102026", "Default", "GPMSoft", "Extensions", "chatgpt-login-helper");
  try {
    await writeExtension(source, "source-worker", "source-diagnostic", "helper-key");
    await writeExtension(target, "stale-worker", "stale-diagnostic", "helper-key");
    await writeFile(settingsPath, JSON.stringify({ ProfileSavePath: profileRoot, DefaultExtensions: "ignored" }));
    await writeFile(join(target, "gpm_extension_fixed_id"), "fixed-id");
    await mkdir(join(target, "native-host"));
    await writeFile(join(target, "native-host", "registration.json"), "local-registration");

    const result = await syncChatGptExtensionToGpmLegacyProfile({
      profilePath: "qkdP3qmear-05102026",
      helperExtensionPath: source,
      settingsPath,
      expectedBuildId: "test-build"
    });
    assert.equal(result?.status, "copied");
    assert.equal(result?.path, target);
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "source-worker");
    assert.equal(await readFile(join(target, "gpm_extension_fixed_id"), "utf8"), "fixed-id");
    assert.equal(await readFile(join(target, "native-host", "registration.json"), "utf8"), "local-registration");

    const again = await syncChatGptExtensionToGpmLegacyProfile({ profilePath: "qkdP3qmear-05102026", helperExtensionPath: source, settingsPath });
    assert.equal(again?.status, "already_current");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy GPM profile sync is a no-op when settings or the persisted helper is absent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-gpm-profile-absent-"));
  const settingsPath = join(directory, "setting.dat");
  try {
    assert.equal(await syncChatGptExtensionToGpmLegacyProfile({ profilePath: "profile-one", settingsPath }), undefined);
    await writeFile(settingsPath, JSON.stringify({ ProfileSavePath: join(directory, "profiles") }));
    assert.equal(await syncChatGptExtensionToGpmLegacyProfile({ profilePath: "profile-one", settingsPath }), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy GPM profile sync rejects malformed or unsafe ProfileSavePath settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-gpm-profile-settings-"));
  const settingsPath = join(directory, "setting.dat");
  try {
    await writeFile(settingsPath, "not-json");
    await assert.rejects(
      syncChatGptExtensionToGpmLegacyProfile({ profilePath: "profile-one", settingsPath }),
      /not valid JSON/
    );
    await writeFile(settingsPath, JSON.stringify({ ProfileSavePath: "relative-profiles" }));
    await assert.rejects(
      syncChatGptExtensionToGpmLegacyProfile({ profilePath: "profile-one", settingsPath }),
      /must be absolute/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy GPM profile sync refuses unsafe paths, wrong identity, and runtime drift before mutation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-gpm-profile-refusal-"));
  const project = join(directory, "project");
  const profileRoot = join(directory, "profiles");
  const settingsPath = join(directory, "setting.dat");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const target = join(profileRoot, "profile-one", "Default", "GPMSoft", "Extensions", "chatgpt-login-helper");
  try {
    await writeExtension(source, "source-worker", "diagnostic", "source-key");
    await writeExtension(target, "installed-worker", "diagnostic", "wrong-key");
    await writeFile(settingsPath, JSON.stringify({ ProfileSavePath: profileRoot }));
    await assert.rejects(
      syncChatGptExtensionToGpmLegacyProfile({ profilePath: "../outside", helperExtensionPath: source, settingsPath }),
      /safe single relative folder segment/
    );
    await assert.rejects(
      syncChatGptExtensionToGpmLegacyProfile({ profilePath: "profile-one", helperExtensionPath: source, settingsPath }),
      /different manifest identity/
    );
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "installed-worker");

    await writeExtension(target, "installed-worker", "diagnostic", "source-key");
    await assert.rejects(
      syncChatGptExtensionToGpmLegacyProfile({
        profilePath: "profile-one",
        helperExtensionPath: source,
        settingsPath,
        expectedBuildId: "different-runtime-build"
      }),
      (error: unknown) => Boolean(
        error
        && typeof error === "object"
        && "code" in error
        && error.code === "CHATGPT_EXTENSION_RUNTIME_RESTART_REQUIRED"
      )
    );
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "installed-worker");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("extension sync handles every matching target across discovery batches and preserves local configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-batches-"));
  const source = join(directory, "extensions", "chatgpt-login-helper");
  const parent = join(directory, ".gologin", "extensions", "user-extensions");
  try {
    await writeExtension(source, "new-worker");
    for (let index = 0; index < 9; index++) {
      const target = join(parent, `helper-${index}`);
      await writeExtension(target, index === 8 ? "new-worker" : "old-worker");
      await mkdir(join(target, "local"));
      await writeFile(join(target, "local", "config.json"), `config-${index}`);
    }
    const unrelated = join(parent, "unrelated");
    await mkdir(unrelated);
    await writeFile(join(unrelated, "manifest.json"), JSON.stringify({ name: "Other extension" }));
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: directory, userProfile: directory });
    assert.equal(result.targets.length, 9);
    assert.equal(result.targets.filter((target) => target.status === "copied").length, 8);
    assert.equal(result.targets.filter((target) => target.status === "already_current").length, 1);
    for (let index = 0; index < 9; index++) {
      const target = join(parent, `helper-${index}`);
      for (const file of await readdir(source, { recursive: true, withFileTypes: true })) {
        if (file.isFile()) {
          const sourceFile = join(file.parentPath, file.name);
          assert.deepEqual(await readFile(join(target, sourceFile.slice(source.length + 1))), await readFile(sourceFile));
        }
      }
      assert.equal(await readFile(join(target, "local", "config.json"), "utf8"), `config-${index}`);
    }
    assert.deepEqual(JSON.parse(await readFile(join(unrelated, "manifest.json"), "utf8")), { name: "Other extension" });
    assert.equal((await readdir(parent)).length, 10);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("extension sync refuses source content drift during copying before replacing the target", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-source-race-"));
  const source = join(directory, "extensions", "chatgpt-login-helper");
  const parent = join(directory, ".gologin", "extensions", "user-extensions");
  const target = join(parent, "helper");
  const originalCopyFile = fs.copyFile;
  try {
    await writeExtension(source, "verified-worker");
    await writeExtension(target, "installed-worker");
    context.mock.method(fs, "copyFile", async (...args: Parameters<typeof fs.copyFile>) => {
      if (args[0] === join(source, "service_worker.js")) await writeFile(args[0], "changed-during-copy");
      return originalCopyFile(...args);
    });
    syncBuiltinESMExports();
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: directory, userProfile: directory });
    assert.equal(result.targets[0]?.status, "failed");
    assert.match(result.targets[0]?.error ?? "", /checksum mismatch before atomic swap/);
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "installed-worker");
    assert.deepEqual(await readdir(parent), ["helper"]);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
});

test("extension sync restores the original directory when installed-byte verification fails", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-rollback-"));
  const source = join(directory, "extensions", "chatgpt-login-helper");
  const parent = join(directory, ".gologin", "extensions", "user-extensions");
  const target = join(parent, "helper");
  const originalRename = fs.rename;
  try {
    await writeExtension(source, "new-worker");
    await writeExtension(target, "installed-worker");
    await writeFile(join(target, "config.local"), "keep-me");
    context.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      await originalRename(...args);
      if (String(args[0]).includes(".gla-sync-") && args[1] === target) {
        await writeFile(join(target, "service_worker.js"), "corrupted-after-swap");
      }
    });
    syncBuiltinESMExports();
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: directory, userProfile: directory });
    assert.equal(result.targets[0]?.status, "failed");
    assert.match(result.targets[0]?.error ?? "", /checksum mismatch after atomic swap/);
    assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "installed-worker");
    assert.equal(await readFile(join(target, "config.local"), "utf8"), "keep-me");
    assert.deepEqual(await readdir(parent), ["helper"]);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
});


test("extension sync skips linked GoLogin targets and refuses linked legacy GPM directories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-extension-links-"));
  const source = join(directory, "extensions", "chatgpt-login-helper");
  const outside = join(directory, "outside-helper");
  const parent = join(directory, ".gologin", "extensions", "user-extensions");
  const settingsPath = join(directory, "setting.dat");
  const profileRoot = join(directory, "profiles");
  const legacyParent = join(profileRoot, "profile-one", "Default", "GPMSoft", "Extensions");
  try {
    await writeExtension(source, "new-worker");
    await writeExtension(outside, "outside-worker");
    await mkdir(parent, { recursive: true });
    await symlink(outside, join(parent, "linked-helper"), "junction");
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: directory, userProfile: directory });
    assert.deepEqual(result.targets, []);
    await mkdir(legacyParent, { recursive: true });
    await symlink(outside, join(legacyParent, "chatgpt-login-helper"), "junction");
    await writeFile(settingsPath, JSON.stringify({ ProfileSavePath: profileRoot }));
    await assert.rejects(syncChatGptExtensionToGpmLegacyProfile({ profilePath: "profile-one", helperExtensionPath: source, settingsPath }), /not a safe extension directory/);
    assert.equal(await readFile(join(outside, "service_worker.js"), "utf8"), "outside-worker");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const fault of ["partial cleanup", "occupied target", "rollback blocked"] as const) {
  test("extension sync preserves recovery copies on " + fault, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "gla-swap-fault-"));
    const parent = join(directory, ".gologin", "extensions", "user-extensions");
    const target = join(parent, "helper");
    const originalRename = fs.rename;
    const originalRm = fs.rm;
    try {
      await writeExtension(join(directory, "extensions", "chatgpt-login-helper"), "new");
      await writeExtension(target, "old");
      await writeFile(join(target, "config.local"), "original");
      context.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
        if (fault === "partial cleanup" && String(args[0]).includes(".gla-backup-")) {
          await originalRm(join(String(args[0]), "service_worker.js"));
          throw new Error("partial cleanup");
        }
        return originalRm(...args);
      });
      context.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
        if (fault === "rollback blocked" && String(args[0]).includes(".gla-backup-")) throw new Error("blocked");
        if (String(args[0]).includes(".gla-sync-") && args[1] === target) {
          if (fault === "occupied target") {
            await mkdir(target);
            await writeFile(join(target, "config.local"), "other");
            throw new Error("occupied");
          }
          await originalRename(...args);
          if (fault === "rollback blocked") await writeFile(join(target, "service_worker.js"), "corrupt");
          return;
        }
        await originalRename(...args);
      });
      syncBuiltinESMExports();
      const options = { cwd: directory, userProfile: directory };
      const result = await syncChatGptExtensionToGoLoginUserExtensions(options);
      const names = await readdir(parent);
      const backup = names.find(name => name.includes(".gla-backup-"));
      assert.ok(backup);
      assert.equal(await readFile(join(parent, backup, "config.local"), "utf8"), "original");
      if (fault === "partial cleanup") {
        assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "new");
        assert.equal(await readFile(join(target, "config.local"), "utf8"), "original");
        assert.match(result.targets[0]?.error ?? "", /partial cleanup/);
      } else {
        assert.equal(result.targets[0]?.status, "failed");
        assert.equal(await readFile(join(parent, backup, "service_worker.js"), "utf8"), "old");
        if (fault === "occupied target") assert.equal(await readFile(join(target, "config.local"), "utf8"), "other");
        else assert.ok(names.some(name => name.includes(".gla-sync-")));
      }
      context.mock.restoreAll();
      syncBuiltinESMExports();
      const next = await syncChatGptExtensionToGoLoginUserExtensions(options);
      assert.deepEqual(next.targets.map(entry => [entry.path, entry.status]), [[target, fault === "partial cleanup" ? "already_current" : "failed"]]);
      assert.deepEqual(await readdir(parent), names);
    } finally {
      context.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("GoLogin preparation also restores Uzbekistan without changing helper target counts or its manifest", async () => {
  const { UZEBEKISTAN_NOI_KEY, UZEBEKISTAN_NOI_STATUS } = await import("./core/uzebekistanNoiStatusAssets.js");
  const directory = await mkdtemp(join(tmpdir(), "gla-uz-options-gate-"));
  const project = join(directory, "project"), userProfile = join(directory, "user");
  const source = join(project, "extensions", "chatgpt-login-helper");
  const root = join(userProfile, ".gologin", "extensions", "user-extensions");
  const helper = join(root, "helper"), uzbek = join(root, "uzbek");
  try {
    await writeExtension(source, "source-worker");
    await writeExtension(helper, "source-worker");
    await mkdir(uzbek);
    const manifest = JSON.stringify({ name: "Uzebekistan v1.0.83", version: "1.0.83",
      key: UZEBEKISTAN_NOI_KEY, options_ui: { page: "noi-status/index.html" } });
    await writeFile(join(uzbek, "manifest.json"), manifest);
    const result = await syncChatGptExtensionToGoLoginUserExtensions({ cwd: project, userProfile });
    assert.equal(result.targets.length, 1);
    assert.equal(result.targets[0]?.path, helper);
    assert.equal(await readFile(join(uzbek, "manifest.json"), "utf8"), manifest);
    for (const [name, content] of Object.entries(UZEBEKISTAN_NOI_STATUS)) {
      assert.equal(await readFile(join(uzbek, "noi-status", name), "utf8"), content);
    }
    await writeFile(join(uzbek, "noi-status", "view.js"), "unknown custom bytes");
    await assert.rejects(syncChatGptExtensionToGoLoginUserExtensions({ cwd: project, userProfile }), /retained unchanged/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
