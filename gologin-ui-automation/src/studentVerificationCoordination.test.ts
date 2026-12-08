import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { parseGoogleDesktopOAuthJson } from "./desktop/studentOAuthImport.js";
import { parseStudentRecords } from "./core/studentVerificationData.js";
import { studentAutomaticRestartLimit, studentFlowRunLimit } from "./core/studentVerificationService.js";
import { parseOutlookPool } from './core/studentOutlook.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>(yes => setImmediate(yes));
const mailbox = "rueamcseawe@gmail.com";
const fakeClient = { clientId: "test-only.apps.googleusercontent.com", clientSecret: "fake-unit-secret" };

async function harness(options: { appRoot?: string; credentials?: boolean; connected?: boolean; authorization?: { phase: string; reason?: string; httpStatus?: number } } = {}) {
  const files = new Map<string, Buffer>();
  const root = resolve("test-user-data", "student-verification");
  const credentialsPath = resolve(root, "oauth-client.enc");
  files.set(resolve(root,'extension-config.json'),Buffer.from(JSON.stringify({path:resolve('student-config-fixture.txt'),mailProvider:'gmail'})));
  if (options.credentials !== false) files.set(credentialsPath, Buffer.from(JSON.stringify(fakeClient)));
  let connected = Boolean(options.connected);
  let oauthCount = 0;
  let disconnectCount = 0;
  let stopped = false;
  const authorization = deferred<void>();
  const opened = deferred<void>();
  const browsers: Array<{ signal: AbortSignal; controller: AbortController; authorizeGmail(url: string): Promise<void> }> = [];
  const calls: Array<Record<string, unknown>> = [];
  let start!: (browser: any, clientId: string) => Promise<any>;
  let jobProgress!: (jobId: string) => Promise<any>;
  let jobs: Array<Record<string, unknown>> = [];
  let statusGate: Promise<void> | undefined;
  let readGate: Promise<void> | undefined;
  let writeGate: Promise<void> | undefined;
  const dependencies: Record<string, unknown> = {
    electron: { app: { getPath: () => resolve("test-user-data"), ...(options.appRoot ? { getAppPath: () => options.appRoot } : {}) }, safeStorage: {
      isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString()
    } },
    "node:path": await import("node:path"),
    "node:fs/promises": {
      readFile: async (path: string, encoding?: string) => {
        if (readGate) await readGate;
        const value = files.get(resolve(path));
        if (!value) throw Object.assign(new Error("missing fixture"), { code: "ENOENT" });
        return encoding ? value.toString() : value;
      },
      stat: async () => ({ isFile: () => true, size: 100 }),
      unlink: async (path: string) => { if (!files.delete(resolve(path))) throw Object.assign(new Error("missing fixture"), { code: "ENOENT" }); }
    },
    "../utils/atomicFile.js": {
      readJsonStrict: async (path: string, validate: (value: unknown) => boolean) => {
        const value = files.get(resolve(path));
        if (!value) return null;
        const parsed = JSON.parse(value.toString());
        return validate(parsed) ? parsed : null;
      },
      atomicWriteFile: async (path: string, value: string | Buffer) => { if (writeGate) await writeGate; files.set(resolve(path), Buffer.from(value)); }
    },
    "../core/studentGmail.js": { GmailOAuthClient: class {
      authorizationDiagnostic() { return { ...(options.authorization ?? { phase: "idle" }) }; }
      async status() { return { connected, ...(connected ? { email: mailbox } : {}) }; }
      async disconnect() { disconnectCount++; connected = false; }
      async connect(input: { signal: AbortSignal; openAuthorizationUrl(url: string): Promise<void> }) {
        oauthCount++;
        let abort!: () => void;
        const cancelled = new Promise<never>((_, reject) => { abort = () => reject(new Error("oauth cancelled")); input.signal.addEventListener("abort", abort, { once: true }); });
        try {
          await Promise.race([input.openAuthorizationUrl("https://accounts.google.com/o/oauth2/auth?fixture-only=1"), cancelled]);
          opened.resolve();
          await Promise.race([authorization.promise, cancelled]);
          input.signal.throwIfAborted(); connected = true;
          return { email: mailbox };
        } finally { input.signal.removeEventListener("abort", abort); }
      }
    } },
    '../core/studentOutlook.js': {parseOutlookPool,OutlookPool:class {async summary(){return {accounts:1,ready:true};}async mailbox(email:string){return {check:async()=>({connected:true}),status:async()=>({connected:true,email})};}}},
    "../core/studentVerificationService.js": {
      studentAutomaticRestartLimit, studentFlowRunLimit, StudentVerificationService: class {
      async status() { if (statusGate) await statusGate; return jobs; }
      async stop() { stopped = true; }
      async startFromQueue(input: Record<string, unknown>, browser: { signal: AbortSignal }) {
        browser.signal.throwIfAborted(); calls.push(input); return { jobId: `job-${calls.length}` };
      }
    } },
    "../core/studentVerificationExtensionBridge.js": { StudentVerificationExtensionBridge: class {
      constructor(input: { start: typeof start; jobProgress: typeof jobProgress }) { start = input.start; jobProgress = input.jobProgress; }
      stop() { for (const browser of browsers) browser.controller.abort(); }
      handle() { throw new Error("not used"); }
    } },
    "../core/chatgptExtensionBridgeRuntime.js": { acquirePersistentChatGptBridge: async () => ({ setStudentWorkflowHandler() {} }) },
    "../core/studentVerificationData.js": { parseStudentRecords },
    "./studentOAuthImport.js": { parseGoogleDesktopOAuthJson }
  };
  const source = await readFile(new URL("./desktop/studentVerificationRuntime.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exported: Record<string, any> = {};
  vm.runInNewContext(compiled, { exports: exported, require: (name: string) => {
    assert.ok(name in dependencies, `unexpected production dependency: ${name}`); return dependencies[name];
  }, Buffer, AbortController, Promise }, { filename: "studentVerificationRuntime.production.js" });
  const runtime = exported.createStudentRuntime();
  const browser = (receipt?: Promise<void>) => {
    const controller = new AbortController();
    const result = { controller, signal: controller.signal, async authorizeGmail() {
      if (receipt) await receipt;
      controller.signal.throwIfAborted();
    } };
    browsers.push(result); return result;
  };
  return { runtime, browser, start: (who: any, clientId: string) => start(who, clientId), authorization, opened, calls,
    counts: () => ({ oauthCount, disconnectCount, stopped }),
    gateStatus: (promise?: Promise<void>) => { statusGate = promise; },
    gateRead: (promise?: Promise<void>) => { readGate = promise; },
    gateWrite: (promise?: Promise<void>) => { writeGate = promise; },
    progress: (jobId: string) => jobProgress(jobId),
    setJobs: (value: Array<Record<string, unknown>>) => { jobs = value; },
    storedConfig: () => JSON.parse(files.get(resolve(root, "extension-config.json"))!.toString()),
    putConfig: (value: Record<string, unknown>) => files.set(resolve(root, "extension-config.json"), Buffer.from(JSON.stringify({mailProvider:'gmail',...value}))),
    put: (path: string, value: string) => files.set(resolve(path), Buffer.from(value)) };
}

test("simultaneous extension starts share exactly one mailbox OAuth and queue independent client IDs", async () => {
  const h = await harness();
  const first = h.start(h.browser(), "profile-a");
  const second = h.start(h.browser(), "profile-b");
  await h.opened.promise;
  assert.equal(h.counts().oauthCount, 1); assert.equal(h.calls.length, 0);
  h.authorization.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(h.calls.map(call => call.profileId).sort(), ["profile-a", "profile-b"]);
  for (const call of h.calls) { assert.equal("accountEmail" in call, false); assert.equal(call.mailboxEmail, mailbox); assert.equal(call.automaticRestartLimit,50); assert.equal(call.flowRunLimit,51); }
});

test('Outlook starts select the record mailbox without opening Gmail OAuth',async()=>{
  const h=await harness({credentials:false});
  h.putConfig({path:resolve('outlook-students.txt'),mailProvider:'outlook',flowRunLimit:6});
  await h.start(h.browser(),'outlook-profile');
  assert.equal(h.counts().oauthCount,0);assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].mailboxFromRecord,true);assert.equal(h.calls[0].mailRouteConfirmed,true);
  assert.equal(h.calls[0].mailboxEmail,undefined);assert.equal(h.calls[0].flowRunLimit,6);
});

test("setup preserves pending OAuth phase separately from Gmail connection and reports bounded failure diagnostics", async () => {
  const pending = await harness({ authorization: { phase: "exchanging_token" } });
  const status = await pending.runtime.setup();
  assert.equal(status.gmail.connected, false);
  assert.equal(status.automaticRestartLimit, 50);
  assert.equal(status.flowRunLimit, 51);
  assert.deepEqual({ ...status.authorization }, { phase: "exchanging_token" });
  assert.equal(pending.counts().oauthCount, 0);
  const failure = await harness({ authorization: { phase: "failed", reason: "token_http_error", httpStatus: 400 } });
  assert.deepEqual({ ...(await failure.runtime.setup()).authorization }, { phase: "failed", reason: "token_http_error", httpStatus: 400 });
});

test("Operator persists a custom automatic restart limit with the TXT queue", async () => {
  const h = await harness({ connected: true });
  const path = resolve("student-config-fixture.txt");
  h.put(path, "Example University\nExample\nStudent\n1\n1\n2000\nstudent@example.edu\n");
  await h.runtime.configure({ path, automaticRestartLimit: 17 });
  const setup = await h.runtime.setup();
  assert.equal(setup.path,path); assert.equal(setup.automaticRestartLimit,17); assert.equal(setup.flowRunLimit,18);
  assert.deepEqual(h.storedConfig(), { path, automaticRestartLimit: 17, flowRunLimit: 18,mailProvider:'gmail',outlookPath:'C:\\New_folder\\Code\\python\\Uzebekistan\\kho_outlook.txt' });
});

test("legacy stored restart caps migrate to total run caps without resetting user settings", async () => {
  const h = await harness({ connected: true });
  const path = resolve("legacy-students.txt");
  for (const automaticRestartLimit of [0, 17, 50, 1000]) {
    h.putConfig({ path, automaticRestartLimit });
    const setup = await h.runtime.setup();
    assert.equal(setup.path, path); assert.equal(setup.flowRunLimit, automaticRestartLimit + 1);
    await h.start(h.browser(), `legacy-${automaticRestartLimit}`);
    assert.equal(h.calls.at(-1)?.flowRunLimit, automaticRestartLimit + 1);
  }
});

test("total run cap takes precedence and persists its legacy compatibility value", async () => {
  const h = await harness({ connected: true });
  const path = resolve("total-run-students.txt");
  h.put(path, "Example University\nExample\nStudent\n1\n1\n2000\nstudent@example.edu\n");
  h.putConfig({ path, automaticRestartLimit: 17, flowRunLimit: 4 });
  assert.equal((await h.runtime.setup()).flowRunLimit, 4);
  assert.equal((await h.runtime.setup()).automaticRestartLimit, 3);
  for (const flowRunLimit of [1, 6, 1001]) {
    await h.runtime.configure({ path, flowRunLimit, automaticRestartLimit: 17 });
    assert.deepEqual(h.storedConfig(), { path, flowRunLimit, automaticRestartLimit: flowRunLimit - 1,mailProvider:'gmail',outlookPath:'C:\\New_folder\\Code\\python\\Uzebekistan\\kho_outlook.txt' });
    await h.start(h.browser(), `total-${flowRunLimit}`);
    assert.equal(h.calls.at(-1)?.flowRunLimit, flowRunLimit);
    assert.equal(h.calls.at(-1)?.automaticRestartLimit, flowRunLimit - 1);
  }
  const previous = h.storedConfig();
  for (const flowRunLimit of [0, 1002, 2.5, "5", null]) {
    await assert.rejects(h.runtime.configure({ path, flowRunLimit }));
    assert.deepEqual(h.storedConfig(), previous);
  }
});

test("extension progress reads current totals and falls back only for legacy jobs", async () => {
  const h = await harness();
  h.setJobs([{ id: "new", state: "restarting", flowRunCount: 4, flowRunLimit: 8, restartCount: 20, automaticRestartLimit: 50, message: "current" },
    { id: "old", state: "restarting", restartCount: 2, automaticRestartLimit: 17, message: "legacy" }]);
  assert.deepEqual({ ...await h.progress("new") }, { flowRunCount: 4, flowRunLimit: 8, message: "current" });
  assert.deepEqual({ ...await h.progress("old") }, { flowRunCount: 3, flowRunLimit: 18, message: "legacy" });
  h.setJobs([{ id: "new", flowRunCount: 5, flowRunLimit: 8, message: "updated" }]);
  assert.equal((await h.progress("new")).flowRunCount, 5);
  assert.equal(await h.progress("missing"), undefined);
});

test("owner cancellation after authorization tab receipt removes only owner waiter", async () => {
  const h = await harness(); const owner = h.browser();
  const first = h.start(owner, "owner"); const firstCheck = assert.rejects(first, /gmail_authorization_failed/);
  const second = h.start(h.browser(), "other");
  await h.opened.promise; owner.controller.abort();
  await firstCheck; h.authorization.resolve(); await second;
  assert.equal(h.counts().oauthCount, 1); assert.deepEqual(h.calls.map(call => call.profileId), ["other"]);
});

test("owner cancellation before tab receipt safely fails shared cold authorization without jobs or duplicate OAuth", async () => {
  const h = await harness(); const receipt = deferred<void>(); const owner = h.browser(receipt.promise);
  const first = h.start(owner, "owner"); const second = h.start(h.browser(), "other");
  const checks = [assert.rejects(first, /gmail_authorization_failed/), assert.rejects(second, /gmail_authorization_failed/)];
  await tick(); assert.equal(h.counts().oauthCount, 1);
  owner.controller.abort(); receipt.resolve(); await Promise.all(checks);
  assert.equal(h.calls.length, 0); assert.equal(h.counts().oauthCount, 1);
});

test("cold setup missing credentials fails before OAuth or any queue reservation", async () => {
  const h = await harness({ credentials: false });
  await assert.rejects(h.start(h.browser(), "profile"), /gmail_setup_required/);
  assert.equal(h.counts().oauthCount, 0); assert.equal(h.calls.length, 0);
});

test("configuration claims gate before awaited status and keeps starts blocked until write completes", async () => {
  const h = await harness({ connected: true }); const status = deferred<void>(); const write = deferred<void>();
  const path = resolve("student-fixture.txt"); h.put(path, "Example University\nExample\nStudent\n1\n1\n2000\nstudent@example.edu\n");
  h.gateStatus(status.promise); h.gateWrite(write.promise);
  const configuring = h.runtime.configure({ path, automaticRestartLimit: 50 });
  await assert.rejects(h.start(h.browser(), "blocked-status"), /already_running/);
  status.resolve(); await tick();
  await assert.rejects(h.start(h.browser(), "blocked-write"), /already_running/);
  write.resolve(); await configuring;
  await h.start(h.browser(), "after-write"); assert.equal(h.calls.length, 1);
});

test("OAuth save gate excludes starts while status and credential read are suspended", async () => {
  const h = await harness({ connected: true }); const status = deferred<void>(); const read = deferred<void>();
  h.gateStatus(status.promise); h.gateRead(read.promise);
  const saving = h.runtime.saveOAuth({ clientId: "different-test.apps.googleusercontent.com", clientSecret: "fake-replacement" });
  await assert.rejects(h.start(h.browser(), "blocked-status"), /already_running/);
  status.resolve(); await tick();
  await assert.rejects(h.start(h.browser(), "blocked-read"), /already_running/);
  read.resolve(); await saving;
  assert.equal(h.counts().disconnectCount, 1); assert.equal(h.calls.length, 0);
});

test("shutdown aborts shared OAuth and all waiters; late authorization cannot queue jobs", async () => {
  const h = await harness();
  const first = h.start(h.browser(), "first"); const second = h.start(h.browser(), "second");
  const checks = [assert.rejects(first, /gmail_authorization_failed/), assert.rejects(second, /gmail_authorization_failed/)];
  await h.opened.promise; await h.runtime.stop(); h.authorization.resolve(); await Promise.all(checks); await tick();
  assert.equal(h.counts().stopped, true); assert.equal(h.calls.length, 0);
  await assert.rejects(h.start(h.browser(), "after-stop"), /already_running/);
});

test("portable bundle relocates only the legacy Student and Outlook defaults", async () => {
  const appRoot = resolve("bundle with spaces", "gologin-ui-automation");
  const h = await harness({ appRoot });
  const oldRoot = ["C:", "New_folder", "Code", "python", "Uzebekistan"].join("\\");
  const oldRootForwardSlash = oldRoot.replaceAll("\\", "/").toLowerCase();
  h.putConfig({ path: `${oldRoot}\\Student_info.txt`, outlookPath: `${oldRootForwardSlash}/kho_outlook.txt` });
  const setup = await h.runtime.setup();
  assert.equal(setup.path, resolve(appRoot, "..", "Uzebekistan", "Student_info.txt"));
  assert.equal(setup.outlookPath, resolve(appRoot, "..", "Uzebekistan", "kho_outlook.txt"));
  const custom = resolve("my custom data", "Student_info.txt");
  const customOutlook = resolve("my custom data", "kho_outlook.txt");
  h.putConfig({ path: custom, outlookPath: customOutlook });
  const configured = await h.runtime.setup();
  assert.equal(configured.path, custom);
  assert.equal(configured.outlookPath, customOutlook);
});

test("source runtime retains its existing legacy defaults outside the bundle", async () => {
  const h = await harness();
  h.putConfig({ path: "C:\\New_folder\\Code\\python\\Uzebekistan\\Student_info.txt" });
  const setup = await h.runtime.setup();
  assert.equal(setup.path, resolve("C:\\", "New_folder", "Code", "python", "Uzebekistan", "Student_info.txt"));
  assert.equal(setup.outlookPath, resolve("C:\\", "New_folder", "Code", "python", "Uzebekistan", "kho_outlook.txt"));
});
