import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { matchingVerificationUrls, type GmailMessageQuery } from './studentGmail.js';

export interface StudentMailbox {
  status(signal?: AbortSignal): Promise<{ connected: boolean; email?: string }>;
  findVerificationMessage(query: GmailMessageQuery): Promise<{ messageId: string; url: string } | null>;
  readDiagnostics?(verificationId: string): MailboxReadDiagnostics | undefined;
}
export interface MailboxReadDiagnostics {
  provider: 'dongvanfb'; totalMessages: number; senderMessages: number;
  sessionMessages: number; usedMessages: number; checkedAt: number;
}
export function mailboxReadProgress(value: MailboxReadDiagnostics | undefined): string | undefined {
  if (!value || value.provider !== 'dongvanfb' || ![value.totalMessages,value.senderMessages,value.sessionMessages,value.usedMessages].every(count=>Number.isInteger(count)&&count>=0&&count<=10000)) return;
  const counts=`dongvanfb đã trả ${value.totalMessages} thư; ${value.senderMessages} thư từ SheerID`;
  return `${counts}; ${value.sessionMessages} thư có link đúng phiên${value.usedMessages?` (${value.usedMessages} thư đã xử lý)`:''}.`;
}
export type OutlookCode = 'outlook_pool_unavailable' | 'outlook_pool_invalid' | 'outlook_account_missing' | 'outlook_account_conflict' | 'outlook_authorization_failed' | 'outlook_mailbox_mismatch' | 'outlook_graph_failed' | 'outlook_message_ambiguous' | 'outlook_result_limit';
export class OutlookError extends Error {
  constructor(readonly code: OutlookCode, readonly httpStatus?: number, readonly reason?: string) { super(code); }
}
interface Credential { email: string; clientId: string; refreshToken: string; sourceHash: string }
interface VendorMessage { uid?: string | number; date: string; from: unknown; message: string; to?: unknown }
const endpoint = 'https://tools.dongvanfb.net/api/graph_messages';
const address = (value: string) => /^[^\s@<>(),;]+@[^\s@<>(),;]+\.[^\s@<>(),;]+$/.test(value);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const accountKey = (c: Credential) => digest(c.email.toLowerCase() + '\n' + c.clientId);

function senderMatches(from: unknown): boolean {
  if (typeof from === 'string') return from.trim().toLowerCase() === 'verify@sheerid.com' || /^[^<>\r\n]*<verify@sheerid\.com>$/i.test(from.trim());
  return Array.isArray(from) && from.length === 1 && typeof from[0]?.address === 'string' && from[0].address.toLowerCase() === 'verify@sheerid.com';
}
function messageDate(value: unknown): { timestamp?: number } | null {
  if (typeof value !== 'string') return null;
  // Live dongvanfb dates have no timezone and ambiguous day/month ordering.
  // Do not guess their timestamp; exact session/token matching remains required.
  if (/^(?:[01]\d|2[0-3]):[0-5]\d - (?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|[12]\d|3[01])\/\d{4}$/.test(value)) return {};
  const timestamp = /^\d{4}-\d{2}-\d{2}T/.test(value) || /(?:GMT|[+-]\d{4})$/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? { timestamp } : null;
}

export function parseOutlookPool(text: string): Map<string, Credential> {
  const accounts = new Map<string, Credential>();
  if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new OutlookError('outlook_pool_invalid');
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const columns = line.split('|');
    if (columns.length !== 4) throw new OutlookError('outlook_pool_invalid');
    const [email, , refreshToken, clientId] = columns.map(value => value.trim());
    if (!address(email) || !refreshToken || refreshToken.length > 16384 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId)) throw new OutlookError('outlook_pool_invalid');
    const key = email.toLowerCase(), sourceHash = digest(clientId + '\n' + refreshToken);
    if (accounts.has(key) && accounts.get(key)!.sourceHash !== sourceHash) throw new OutlookError('outlook_account_conflict');
    // Passwords are neither retained nor sent to the mail API.
    accounts.set(key, { email, clientId, refreshToken, sourceHash });
  }
  return accounts;
}

function shared<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('outlook_cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal?.removeEventListener('abort', abort); resolve(value); }, error => { signal?.removeEventListener('abort', abort); reject(error); });
  });
}

export class OutlookPool {
  private clients = new Map<string, OutlookMailbox>();
  constructor(private path: () => Promise<string>, private fetcher: typeof fetch = fetch) {}
  private async accounts() {
    try {
      const path = await this.path(), file = await stat(path);
      if (!file.isFile() || file.size > 16 * 1024 * 1024) throw new OutlookError('outlook_pool_invalid');
      return parseOutlookPool(await readFile(path, 'utf8'));
    } catch (error) { if (error instanceof OutlookError) throw error; throw new OutlookError('outlook_pool_unavailable'); }
  }
  async summary(): Promise<{ accounts: number; ready: boolean; error?: OutlookCode }> {
    try { const accounts = await this.accounts(); return { accounts: accounts.size, ready: accounts.size > 0 }; }
    catch (error) { return { accounts: 0, ready: false, error: error instanceof OutlookError ? error.code : 'outlook_pool_unavailable' }; }
  }
  async mailbox(email: string): Promise<OutlookMailbox> {
    const credential = (await this.accounts()).get(email.toLowerCase());
    if (!credential) throw new OutlookError('outlook_account_missing');
    const key = accountKey(credential), cached = this.clients.get(key);
    if (cached?.sourceHash === credential.sourceHash) return cached;
    const client = new OutlookMailbox(credential, this.fetcher);
    this.clients.set(key, client); return client;
  }
}

export class OutlookMailbox implements StudentMailbox {
  readonly sourceHash: string;
  private reading?: Promise<VendorMessage[]>;
  private diagnostics = new Map<string,MailboxReadDiagnostics>();
  readDiagnostics(verificationId: string) { const value=this.diagnostics.get(verificationId); return value ? {...value} : undefined; }
  constructor(private credential: Credential, private fetcher: typeof fetch) { this.sourceHash = credential.sourceHash; }
  private async load(): Promise<VendorMessage[]> {
    try {
      const response = await this.fetcher(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: this.credential.email, refresh_token: this.credential.refreshToken, client_id: this.credential.clientId, list_mail: 'all' })
      });
      if (!response.ok) throw new OutlookError([401, 403].includes(response.status) ? 'outlook_authorization_failed' : 'outlook_graph_failed', response.status);
      // Never log the response: the vendor can echo passwords and message contents.
      const limit = 32 * 1024 * 1024;
      if (Number(response.headers.get('content-length')) > limit) throw new OutlookError('outlook_result_limit');
      const reader = response.body?.getReader();
      if (!reader) throw new OutlookError('outlook_graph_failed');
      const chunks: Uint8Array[] = []; let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.length;
          if (size > limit) { await reader.cancel(); throw new OutlookError('outlook_result_limit'); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!payload || payload.status !== true) throw new OutlookError('outlook_authorization_failed', undefined, 'vendor_rejected');
      if (typeof payload.email !== 'string' || payload.email.toLowerCase() !== this.credential.email.toLowerCase()) throw new OutlookError('outlook_mailbox_mismatch');
      if (!Array.isArray(payload.messages)) throw new OutlookError('outlook_graph_failed');
      if (payload.messages.length > 10000) throw new OutlookError('outlook_result_limit');
      return payload.messages;
    } catch (error) {
      if (error instanceof OutlookError) throw error;
      throw new OutlookError('outlook_graph_failed');
    }
  }
  private messages(signal?: AbortSignal): Promise<VendorMessage[]> {
    signal?.throwIfAborted();
    if (!this.reading) {
      const running = this.load(); this.reading = running;
      void running.finally(() => { if (this.reading === running) this.reading = undefined; }).catch(() => undefined);
    }
    // Share in-flight reads only; each subsequent poll asks for fresh messages.
    return shared(this.reading, signal);
  }
  async status(signal?: AbortSignal) { await this.messages(signal); return { connected: true, email: this.credential.email }; }
  async check() { const messages = await this.messages(); return { connected: true as const, messageCount: messages.length }; }
  async findVerificationMessage(query: GmailMessageQuery) {
    const recipient = query.recipientEmail ?? query.email;
    if (query.email.toLowerCase() !== this.credential.email.toLowerCase() || !address(recipient) || !/^[a-f0-9]{24}$/i.test(query.verificationId) || !/^[a-f0-9]{24}$/i.test(query.programId) || !Number.isFinite(query.submittedAt)) throw new OutlookError('outlook_mailbox_mismatch');
    const messages = await this.messages(query.signal), earliest = Math.max(0, query.submittedAt - 60000);
    const diagnostic:MailboxReadDiagnostics={provider:'dongvanfb',totalMessages:messages.length,senderMessages:0,sessionMessages:0,usedMessages:0,checkedAt:Date.now()};
    this.diagnostics.delete(query.verificationId);
    this.diagnostics.set(query.verificationId,diagnostic);
    if(this.diagnostics.size>64)this.diagnostics.delete(this.diagnostics.keys().next().value!);
    const candidates: { messageId: string; url: string }[] = [];
    for (const message of messages) {
      query.signal?.throwIfAborted();
      if (!message || (message.uid !== undefined && (!['string','number'].includes(typeof message.uid) || String(message.uid).length > 512))) continue;
      if (!senderMatches(message.from) || typeof message.message !== 'string') continue;
      diagnostic.senderMessages++;
      const date = messageDate(message.date);
      if (!date || date.timestamp !== undefined && date.timestamp < earliest) continue;
      // The documented response omits To. Then only the exact requested mailbox
      // can be used as recipient; never infer aliases or forwarding routes.
      if (message.to !== undefined) {
        if (!Array.isArray(message.to) || !message.to.some((to: unknown) => typeof to === 'object' && to !== null && typeof (to as { address?: unknown }).address === 'string' && (to as { address: string }).address.toLowerCase() === recipient.toLowerCase())) continue;
      } else if (recipient.toLowerCase() !== this.credential.email.toLowerCase()) continue;
      // UID can be missing or folder-local. Account, date and body give a stable
      // identity without depending on response order or exposing message data.
      const messageId = 'outlook:' + accountKey(this.credential) + ':' + digest((message.uid ?? '') + '\n' + message.date + '\n' + message.message);
      const links = matchingVerificationUrls({ mimeType: 'text/html', body: { data: Buffer.from(message.message).toString('base64url') } }, query);
      if (links.length > 1) throw new OutlookError('outlook_message_ambiguous');
      if (links.length) diagnostic.sessionMessages++;
      if (query.usedMessageIds.includes(messageId)) { if(links.length)diagnostic.usedMessages++; continue; }
      if (links.length) candidates.push({ messageId, url: links[0] });
    }
    if (new Set(candidates.map(candidate => candidate.url)).size > 1) throw new OutlookError('outlook_message_ambiguous');
    return candidates[0] ?? null;
  }
}
