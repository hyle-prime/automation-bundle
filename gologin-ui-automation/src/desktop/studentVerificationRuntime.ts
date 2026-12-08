import { app, safeStorage } from "electron";
import { readFile, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { atomicWriteFile, readJsonStrict } from "../utils/atomicFile.js";
import { GmailOAuthClient, type GmailOAuthCredentials, type GmailAuthorizationDiagnostic } from "../core/studentGmail.js";
import { StudentVerificationService, studentAutomaticRestartLimit, studentFlowRunLimit } from "../core/studentVerificationService.js";
import { StudentVerificationExtensionBridge } from "../core/studentVerificationExtensionBridge.js";
import { acquirePersistentChatGptBridge } from "../core/chatgptExtensionBridgeRuntime.js";
import type { ChatGptExtensionBridge } from "../core/chatgptExtensionBridge.js";
import { parseStudentRecords } from "../core/studentVerificationData.js";
import { parseGoogleDesktopOAuthJson } from "./studentOAuthImport.js";
import { OutlookPool, parseOutlookPool, type StudentMailbox } from '../core/studentOutlook.js';

export interface StudentOAuthStatus { oauthConfigured: boolean; gmail: { connected: boolean; email?: string }; authorization?: GmailAuthorizationDiagnostic }
export interface StudentSetupStatus extends StudentOAuthStatus { path: string; automaticRestartLimit: number; flowRunLimit: number; bridgeReady: boolean; mailProvider: 'gmail'|'outlook'; outlookPath: string; outlook: {accounts:number;ready:boolean;error?:string} }
interface StudentExtensionConfig { path: string; automaticRestartLimit?: number; flowRunLimit?: number; mailProvider?:'gmail'|'outlook'; outlookPath?:string }
const legacyDataRoot = join("C:\\", "New_folder", "Code", "python", "Uzebekistan");
export function resolveStudentDataPath(value: string | undefined, filename: string, dataRoot: string): string {
  // Only relocate the old built-in default; a user-selected custom path stays intact.
  const legacyDefault = new RegExp(`^c:[\\\\/]new_folder[\\\\/]code[\\\\/]python[\\\\/]uzebekistan[\\\\/]${filename.replace(".", "\\.")}$`, "i");
  return !value || legacyDefault.test(value) ? join(dataRoot, filename) : value;
}
const terminal = new Set(["verified", "rejected", "manual_required", "unknown", "cancelled", "failed"]);
function validConfig(value: unknown): value is StudentExtensionConfig {
  if (!value || typeof value !== "object") return false;
  const config = value as StudentExtensionConfig;
  return typeof config.path === "string" && isAbsolute(config.path) &&
    (config.automaticRestartLimit === undefined || Number.isInteger(config.automaticRestartLimit) && config.automaticRestartLimit >= 0 && config.automaticRestartLimit <= 1000) &&
    (config.flowRunLimit === undefined || Number.isInteger(config.flowRunLimit) && config.flowRunLimit >= 1 && config.flowRunLimit <= 1001) &&
    (config.mailProvider === undefined || ['gmail','outlook'].includes(config.mailProvider)) && (config.outlookPath === undefined || typeof config.outlookPath === 'string' && isAbsolute(config.outlookPath));
}
export function createStudentRuntime() {
  const root = join(app.getPath("userData"), "student-verification");
  const tokenPath = join(root, "gmail-token.enc");
  const credentialPath = join(root, "oauth-client.enc");
  const configPath = join(root, "extension-config.json");
  let currentGmail: GmailOAuthClient | undefined;
  let connecting: AbortController | undefined;
  let connectionPromise: Promise<{ email: string }> | undefined;
  let initializingGmail: Promise<GmailOAuthClient> | undefined;
  let activeStarts = 0;
  let savingOAuth = false;
  let sharedBridge: ChatGptExtensionBridge | undefined;
  let bridgeReady = false;
  let closed = false;
  const readEncrypted = async (path: string): Promise<string | null> => {
    try { return safeStorage.decryptString(await readFile(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("Không đọc được cấu hình hộp thư đã mã hóa."); }
  };
  const writeEncrypted = async (path: string, value: string) => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Kho mã hóa hệ điều hành chưa khả dụng.");
    await atomicWriteFile(path, safeStorage.encryptString(value));
  };
  const gmail = async () => {
    if (currentGmail) return currentGmail;
    if (!initializingGmail) initializingGmail = (async () => {
      const raw = await readEncrypted(credentialPath);
      const credentials: GmailOAuthCredentials = raw ? JSON.parse(raw) : { clientId: "" };
      currentGmail = new GmailOAuthClient(credentials, {
        read: () => readEncrypted(tokenPath), write: value => writeEncrypted(tokenPath, value),
        remove: () => unlink(tokenPath).catch(error => { if (error.code !== "ENOENT") throw error; })
      });
      return currentGmail;
    })().finally(() => { initializingGmail = undefined; });
    return initializingGmail;
  };
  const config = async () => {
    let dataRoot = legacyDataRoot;
    if (typeof app.getAppPath === "function") {
      const siblingRoot = resolve(app.getAppPath(), "..", "Uzebekistan");
      try { if ((await stat(join(siblingRoot, "manifest.json"))).isFile()) dataRoot = siblingRoot; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const stored = await readJsonStrict(configPath, validConfig) ?? { path: join(dataRoot, "Student_info.txt") };
    const flowRunLimit = stored.flowRunLimit === undefined
      ? studentAutomaticRestartLimit(stored.automaticRestartLimit) + 1 : studentFlowRunLimit(stored.flowRunLimit);
    return { path: resolveStudentDataPath(stored.path, "Student_info.txt", dataRoot), automaticRestartLimit: flowRunLimit - 1, flowRunLimit, mailProvider:stored.mailProvider??'outlook' as const, outlookPath:resolveStudentDataPath(stored.outlookPath, "kho_outlook.txt", dataRoot) };
  };
  const outlook = new OutlookPool(async()=>(await config()).outlookPath);
  const mailbox = async(email?:string):Promise<StudentMailbox> => {
    if ((await config()).mailProvider==='gmail') return gmail();
    if(email)return outlook.mailbox(email);
    return {status:async()=>({connected:(await outlook.summary()).ready}),findVerificationMessage:async()=>{throw Error('outlook_account_missing');}};
  };
  // Browser work is supplied by the extension which initiated the hotkey.
  const service = new StudentVerificationService(join(root, "jobs.json"), () => { throw new Error("Cần kích hoạt từ extension."); }, mailbox);
  const extension = new StudentVerificationExtensionBridge({
    start: async (browser, clientId, resumeJobId) => {
      if (savingOAuth || closed) throw new Error("already_running");
      activeStarts++;
      try {
      const selection = await config();
      if(selection.mailProvider==='outlook') {
        browser.signal.throwIfAborted();
        return await service.startFromQueue({path:selection.path,profileId:clientId,mailboxFromRecord:true,mailRouteConfirmed:true,automaticRestartLimit:selection.automaticRestartLimit,flowRunLimit:selection.flowRunLimit},browser,resumeJobId);
      }
      const mail = await gmail();
      let connected = await mail.status();
      if (!connected.connected) {
        if (!await readEncrypted(credentialPath)) throw new Error("gmail_setup_required");
        if (!connectionPromise) {
        connecting = new AbortController();
        // Authorization belongs to the shared mailbox, not to the first job.
        connectionPromise = mail.connect({ expectedEmail: "rueamcseawe@gmail.com", signal: connecting.signal,
          openAuthorizationUrl: url => browser.authorizeGmail(url) }).finally(() => { connecting = undefined; connectionPromise = undefined; });
        void connectionPromise.catch(() => undefined);
        }
        try { connected = { connected: true, email: (await waitForShared(connectionPromise, browser.signal)).email }; }
        catch { throw new Error("gmail_authorization_failed"); }
      }
      if (connected.email?.toLowerCase() !== "rueamcseawe@gmail.com") throw new Error("gmail_authorization_failed");
      browser.signal.throwIfAborted();
      return await service.startFromQueue({ path: selection.path, profileId: clientId, mailboxEmail: connected.email, mailRouteConfirmed: true, automaticRestartLimit: selection.automaticRestartLimit, flowRunLimit: selection.flowRunLimit }, browser,resumeJobId);
      } finally { activeStarts--; }
    },
    jobStatus: async jobId => (await service.status()).find(job => job.id === jobId)?.state,
    jobProgress: async jobId => {
      const job = (await service.status()).find(job => job.id === jobId);
      if (!job) return undefined;
      return { flowRunCount: job.flowRunCount ?? (job.restartCount ?? 0) + 1,
        flowRunLimit: job.flowRunLimit ?? studentAutomaticRestartLimit(job.automaticRestartLimit) + 1, message: job.message };
    }
  });
  const oauthStatus = async (): Promise<StudentOAuthStatus> => {
    const mail = await gmail();
    return { oauthConfigured: Boolean(await readEncrypted(credentialPath)), gmail: await mail.status(), authorization: mail.authorizationDiagnostic() };
  };
  const ensureIdle = async () => {
    if (connecting || activeStarts || (await service.status()).some(job => !terminal.has(job.state))) throw new Error("Chờ tác vụ Verify hoàn tất trước khi đổi cấu hình.");
  };
  const saveOAuth = async (input: GmailOAuthCredentials): Promise<StudentOAuthStatus> => {
    if (savingOAuth) throw new Error("Đang thay cấu hình Verify.");
    savingOAuth = true;
    try {
      await ensureIdle();
      if (!safeStorage.isEncryptionAvailable()) throw new Error("Kho mã hóa hệ điều hành chưa khả dụng.");
      if (!input || typeof input.clientId !== "string" || !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(input.clientId) ||
        (input.clientSecret !== undefined && (typeof input.clientSecret !== "string" || !input.clientSecret.trim() || input.clientSecret.length > 2048))) throw new Error("OAuth Desktop client không hợp lệ.");
      const normalized = { clientId: input.clientId, ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}) };
      const previous = await readEncrypted(credentialPath);
      const old = previous ? JSON.parse(previous) as GmailOAuthCredentials : undefined;
      if (!old || old.clientId !== normalized.clientId || old.clientSecret !== normalized.clientSecret) await (await gmail()).disconnect();
      await writeEncrypted(credentialPath, JSON.stringify(normalized)); currentGmail = undefined;
      return oauthStatus();
    } finally { savingOAuth = false; }
  };
  return {
    service,
    async startBridge() {
      const bridge = await acquirePersistentChatGptBridge();
      if (closed) return;
      sharedBridge = bridge;
      bridge.setStudentWorkflowHandler(input => extension.handle(input));
      bridgeReady = true;
    },
    async setup(): Promise<StudentSetupStatus> { return { ...await config(), ...await oauthStatus(), bridgeReady, outlook:await outlook.summary() }; },
    async outlookCheck(email:string) {
      if(typeof email!=='string'||!email.trim()||email.length>320)throw Error('outlook_account_missing');
      try{return await (await outlook.mailbox(email.trim())).check();}
      catch(error){
        const code=error instanceof Error&&/^outlook_[a-z_]+$/.test(error.message)?error.message:'outlook_graph_failed';
        const reason=(error as {reason?:unknown})?.reason;
        throw Error(code+(reason==='vendor_rejected'?': vendor_rejected':''));
      }
    },
    async configure(input: { path: string; automaticRestartLimit?: number; flowRunLimit?: number; mailProvider?:'gmail'|'outlook';outlookPath?:string }) {
      if (savingOAuth) throw new Error("Đang thay cấu hình Verify.");
      savingOAuth = true;
      try {
      await ensureIdle();
      if (!input || typeof input.path !== "string" || !isAbsolute(input.path)) throw new Error("Cấu hình TXT không hợp lệ.");
      const previous=await config();
      const mailProvider=input.mailProvider??previous.mailProvider,outlookPath=input.outlookPath??previous.outlookPath;
      if(!['gmail','outlook'].includes(mailProvider)||typeof outlookPath!=='string'||!isAbsolute(outlookPath))throw Error('outlook_pool_invalid');
      if(mailProvider==='outlook')parseOutlookPool(await readFile(outlookPath,'utf8'));
      const flowRunLimit = input.flowRunLimit === undefined
        ? studentAutomaticRestartLimit(input.automaticRestartLimit) + 1 : studentFlowRunLimit(input.flowRunLimit);
      const automaticRestartLimit = flowRunLimit - 1;
      parseStudentRecords(await readFile(resolve(input.path), "utf8"));
      await atomicWriteFile(configPath, JSON.stringify({ path: resolve(input.path), automaticRestartLimit, flowRunLimit,mailProvider,outlookPath }));
      } finally { savingOAuth = false; }
    },
    async preview(path: string) { return { ...await service.preview(path), oauthConfigured: Boolean(await readEncrypted(credentialPath)) }; },
    saveOAuth,
    async importOAuth(path: string): Promise<StudentOAuthStatus> {
      const file = await stat(path);
      if (!file.isFile() || file.size > 65_536) throw new Error("File OAuth JSON không hợp lệ hoặc quá lớn.");
      return saveOAuth(parseGoogleDesktopOAuthJson(await readFile(path, "utf8")));
    },
    async stop() {
      closed = true; bridgeReady = false; connecting?.abort();
      sharedBridge?.setStudentWorkflowHandler(undefined);
      extension.stop();
      await service.stop();
    }
  };
}

function waitForShared<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
