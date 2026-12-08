import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export interface SecretStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  remove(): Promise<void>;
}
export interface GmailOAuthCredentials { clientId: string; clientSecret?: string }
export interface GmailAuthorizationDiagnostic {
  phase: 'idle' | 'opening_authorization' | 'awaiting_callback' | 'exchanging_token' | 'checking_mailbox' | 'connected' | 'failed';
  reason?: 'opener_failed' | 'callback_timeout' | 'callback_invalid_state' | 'authorization_denied' | 'token_http_error' | 'mailbox_http_error' | 'mailbox_mismatch' | 'token_storage_failed' | 'cancelled' | 'authorization_failed';
  httpStatus?: number;
}
interface StoredTokens { accessToken: string; refreshToken: string; expiresAt: number; email: string }
interface MimePart { mimeType?: string; body?: { data?: string }; parts?: MimePart[]; headers?: { name: string; value: string }[] }
interface GmailMessage { id: string; internalDate: string; payload?: MimePart }
export interface GmailMessageQuery {
  /** email identifies the connected base mailbox; recipientEmail preserves the exact job route. */
  email: string; recipientEmail?: string; verificationId: string; programId: string; submittedAt: number; usedMessageIds: string[]; signal?: AbortSignal;
}
const GMAIL_MESSAGE_CLOCK_SKEW_MS = 60_000;
const scope = 'https://www.googleapis.com/auth/gmail.readonly';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const api = 'https://gmail.googleapis.com/gmail/v1/users/me';
class GmailHttpError extends Error {
  constructor(readonly status: number) { super(`Gmail/OAuth request failed (HTTP ${status}).`); }
}
export interface GmailMessageFailure {
  code: 'gmail_http_error' | 'gmail_timeout' | 'gmail_network_error' | 'gmail_not_connected' | 'gmail_mailbox_mismatch' | 'gmail_session_invalid' | 'gmail_links_ambiguous' | 'gmail_result_limit' | 'gmail_message_failed' | 'outlook_authorization_failed' | 'outlook_mailbox_mismatch' | 'outlook_graph_failed' | 'outlook_message_ambiguous' | 'outlook_result_limit';
  httpStatus?: number;
}
export function gmailMessageFailure(error: unknown): GmailMessageFailure {
  if (error && typeof error === 'object' && ['outlook_authorization_failed','outlook_mailbox_mismatch','outlook_graph_failed','outlook_message_ambiguous','outlook_result_limit'].includes(String((error as any).code))) return {code:(error as any).code,...(Number.isInteger((error as any).httpStatus)?{httpStatus:(error as any).httpStatus}:{})};
  if (error instanceof GmailHttpError) return { code: 'gmail_http_error',httpStatus: error.status };
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return { code: 'gmail_timeout' };
    if (error instanceof TypeError) return { code: 'gmail_network_error' };
    const codes: Record<string,GmailMessageFailure['code']> = {
      'Connect Gmail before checking mail.': 'gmail_not_connected',
      'Connected Gmail does not match the verification email.': 'gmail_mailbox_mismatch',
      'Missing or invalid verification mailbox/session information.': 'gmail_session_invalid',
      'Multiple different verification links match this session; manual review required.': 'gmail_links_ambiguous',
      'Conflicting verification messages; manual review required.': 'gmail_links_ambiguous',
      'Gmail result limit exceeded; narrow the verification window.': 'gmail_result_limit'
    };
    return { code: codes[error.message] ?? 'gmail_message_failed' };
  }
  return { code: 'gmail_message_failed' };
}
export function validGmailMessageFailure(value: unknown): value is GmailMessageFailure {
  if (!value || typeof value !== 'object') return false;
  const failure = value as GmailMessageFailure;
  return ['gmail_http_error','gmail_timeout','gmail_network_error','gmail_not_connected','gmail_mailbox_mismatch','gmail_session_invalid','gmail_links_ambiguous','gmail_result_limit','gmail_message_failed','outlook_authorization_failed','outlook_mailbox_mismatch','outlook_graph_failed','outlook_message_ambiguous','outlook_result_limit'].includes(failure.code) &&
    (failure.httpStatus === undefined || Number.isInteger(failure.httpStatus) && failure.httpStatus >= 100 && failure.httpStatus <= 599);
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('Gmail request cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const done = () => { signal?.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason ?? new Error('Gmail request cancelled.')); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function matchingVerificationUrls(part: MimePart | undefined, query: GmailMessageQuery): string[] {
  if (!part) return [];
  const candidates: string[] = [];
  const visit = (item: MimePart) => {
    if (item.body?.data && ['text/plain', 'text/html'].includes(item.mimeType ?? '')) {
      const text = Buffer.from(item.body.data, 'base64url').toString('utf8').replace(/&amp;/gi, '&');
      for (const match of text.matchAll(/https:\/\/[^\s<>"']+/g)) {
        let candidate = match[0];
        const preceding = text[(match.index ?? 0) - 1];
        // Plain-text links can be wrapped as (URL) or [URL]. Only an observed
        // opening wrapper permits trimming; punctuation in a bare URL stays intact.
        if (item.mimeType === 'text/plain' && (preceding === '(' || preceding === '[')) {
          const stack: string[] = [];
          const close = preceding === '(' ? ')' : ']';
          for (let index = 0; index < candidate.length; index++) {
            const char = candidate[index];
            if (char === '(' || char === '[') stack.push(char);
            else if (char === ')' || char === ']') {
              const opening = char === ')' ? '(' : '[';
              if (stack[stack.length - 1] === opening) stack.pop();
              else if (!stack.length && char === close) { candidate = candidate.slice(0, index); break; }
            }
          }
        }
        candidates.push(candidate);
      }
    }
    item.parts?.forEach(visit);
  };
  visit(part);
  return [...new Set(candidates.filter((candidate) => {
    try {
      const url = new URL(candidate);
      return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') &&
        ['services.sheerid.com', 'verify.sheerid.com'].includes(url.hostname) &&
        new RegExp(`^/verify/${query.programId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?$`).test(url.pathname) &&
        url.searchParams.getAll('verificationId').length === 1 && url.searchParams.get('verificationId') === query.verificationId &&
        // Observed result-notification links use rr and share the same session.
        // Only the email verification link carries one nonempty emailToken.
        url.searchParams.getAll('emailToken').length === 1 && !!url.searchParams.get('emailToken')?.trim();
    } catch { return false; }
  }))];
}

function header(part: MimePart | undefined, name: string): string {
  return part?.headers?.filter((entry) => entry.name.toLowerCase() === name).map((entry) => entry.value).join(',') ?? '';
}
function containsAddress(value: string, address: string): boolean {
  return (value.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+/gi) ?? []).some((found) => found.toLowerCase() === address.toLowerCase());
}

export class GmailOAuthClient {
  private refreshPromise?: Promise<StoredTokens>;
  private connecting = false;
  private authorizationAttempt = 0;
  private diagnostic: GmailAuthorizationDiagnostic = { phase: 'idle' };
  private generation = 0;
  private lifetime = new AbortController();
  private secretMutation: Promise<void> = Promise.resolve();
  private activeReads = 0;
  private readQueue: Array<{ enter: () => void; reject: (error: unknown) => void; signal: AbortSignal; abort: () => void }> = [];
  constructor(private credentials: GmailOAuthCredentials, private secretStore: SecretStore, private fetcher: typeof fetch = fetch, private timeoutMs = 180_000) {}
  authorizationDiagnostic(): GmailAuthorizationDiagnostic { return { ...this.diagnostic }; }

  private mutateSecret(action: () => Promise<void>): Promise<void> {
    const result = this.secretMutation.then(action);
    this.secretMutation = result.catch(() => undefined);
    return result;
  }
  private saveTokens(tokens: StoredTokens, generation: number): Promise<void> {
    return this.mutateSecret(async () => {
      if (this.generation !== generation) throw new Error('Gmail disconnected before authorization was saved.');
      await this.secretStore.write(JSON.stringify(tokens));
      if (this.generation !== generation) throw new Error('Gmail disconnected while authorization was saved.');
    });
  }

  private async request(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Record<string, any>> {
    const combined = AbortSignal.any([...(signal ? [signal] : []), this.lifetime.signal, AbortSignal.timeout(30_000)]);
    const readonly = url.startsWith(`${api}/`) && (!init.method || init.method === 'GET');
    for (let attempt = 0; ; attempt++) {
      combined.throwIfAborted();
      const release = readonly ? await this.acquireRead(combined) : () => {};
      let retryMs: number | undefined;
      try {
        const response = await this.fetcher(url, { ...init, signal: combined, redirect: 'error' });
        if (!response.ok) {
          if (!readonly || ![429, 502, 503].includes(response.status) || attempt >= 2) throw new GmailHttpError(response.status);
          const retry = response.headers.get('Retry-After');
          const seconds = retry !== null && /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000 : retry ? Math.max(0, Date.parse(retry) - Date.now()) : NaN;
          retryMs = Math.min(5000, Number.isFinite(seconds) ? seconds : 250 * 2 ** attempt) + Math.floor(Math.random() * 100);
          await response.body?.cancel();
        } else return await response.json();
      } finally { release(); }
      await pause(retryMs!, combined);
    }
  }
  private acquireRead(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const enter = () => {
        signal.removeEventListener('abort', entry.abort);
        this.activeReads++;
        let released = false;
        resolve(() => {
          if (released) return; released = true; this.activeReads--;
          const next = this.readQueue.shift(); if (next) next.enter();
        });
      };
      const entry = { enter, reject, signal, abort: () => {
        const index = this.readQueue.indexOf(entry);
        if (index >= 0) this.readQueue.splice(index, 1);
        reject(signal.reason ?? new Error('Gmail request cancelled.'));
      } };
      if (this.activeReads < 2) enter();
      else { this.readQueue.push(entry); signal.addEventListener('abort', entry.abort, { once: true }); if (signal.aborted) entry.abort(); }
    });
  }
  private async stored(): Promise<StoredTokens | null> {
    const raw = await this.secretStore.read();
    if (!raw) return null;
    let value: StoredTokens;
    try { value = JSON.parse(raw); } catch { throw new Error('Stored Gmail authorization is invalid; reconnect Gmail.'); }
    if (!value.accessToken || !value.refreshToken || !value.email || !Number.isFinite(value.expiresAt)) throw new Error('Stored Gmail authorization is invalid; reconnect Gmail.');
    return value;
  }
  async status(): Promise<{ connected: boolean; email?: string }> {
    const tokens = await this.stored();
    return tokens ? { connected: true, email: tokens.email } : { connected: false };
  }
  async disconnect(): Promise<void> {
    this.authorizationAttempt++; this.diagnostic = { phase: 'idle' };
    this.generation++; this.lifetime.abort(new Error('Gmail disconnected.'));
    this.lifetime = new AbortController(); this.refreshPromise = undefined;
    await this.mutateSecret(() => this.secretStore.remove());
  }

  async connect(options: { expectedEmail: string; openAuthorizationUrl: (url: string) => Promise<void>; signal?: AbortSignal }): Promise<{ email: string }> {
    if (this.connecting) throw new Error('Gmail connection is already in progress.');
    if (!this.credentials.clientId.trim()) { this.diagnostic = { phase: 'failed',reason: 'authorization_failed' }; throw new Error('Google Desktop OAuth client ID is required.'); }
    this.connecting = true;
    const generation = this.generation;
    const attempt = ++this.authorizationAttempt;
    const currentPhase: { value: GmailAuthorizationDiagnostic['phase'] } = { value: 'opening_authorization' };
    let failureReason: GmailAuthorizationDiagnostic['reason'];
    let storing = false;
    let callbackReceived = false;
    let finished = false;
    const update = (value: GmailAuthorizationDiagnostic) => { if (!finished && attempt === this.authorizationAttempt && generation === this.generation) this.diagnostic = { ...value }; };
    const stage = (value: GmailAuthorizationDiagnostic['phase']) => { currentPhase.value = value; update({ phase: value }); };
    stage('opening_authorization');
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const server = createServer();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      options.signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Unable to create OAuth callback.');
      const redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;
      const codePromise = new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => { failureReason = 'callback_timeout'; reject(new Error('Gmail authorization timed out.')); }, this.timeoutMs);
        abort = () => { failureReason = 'cancelled'; reject(new Error('Gmail authorization cancelled.')); };
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
        server.on('request', (request, response) => {
          if (callbackReceived) { response.writeHead(409).end('Authorization callback already received.'); return; }
          const url = new URL(request.url ?? '/', redirectUri);
          if (request.method !== 'GET' || url.pathname !== '/oauth2callback' || request.headers.host !== `127.0.0.1:${address.port}`) { response.writeHead(404).end(); return; }
          const suppliedState = url.searchParams.get('state') ?? '';
          if (url.searchParams.getAll('state').length !== 1 || Buffer.byteLength(suppliedState) !== Buffer.byteLength(state) || !timingSafeEqual(Buffer.from(suppliedState), Buffer.from(state))) {
            failureReason = 'callback_invalid_state'; response.writeHead(400).end('Authorization state mismatch.'); reject(new Error('OAuth state mismatch.')); return;
          }
          const code = url.searchParams.get('code');
          if (url.searchParams.has('error') || !code || url.searchParams.getAll('code').length !== 1) { failureReason = 'authorization_denied'; response.writeHead(400).end('Authorization was not completed.'); reject(new Error('Gmail authorization denied.')); return; }
          response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('Authorization received. Return to GoLogin Operator.');
          callbackReceived = true; if (timer) clearTimeout(timer); resolve(code);
        });
      });
      // Attach a rejection handler immediately while the browser-opening callback runs.
      void codePromise.catch(() => undefined);
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({ client_id: this.credentials.clientId, redirect_uri: redirectUri, response_type: 'code', scope, state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', login_hint: options.expectedEmail }).toString();
      const opening = Promise.resolve().then(() => options.openAuthorizationUrl(url.toString())).then(() => { if (!callbackReceived) stage('awaiting_callback'); }, error => { if (!callbackReceived && !finished && !failureReason) failureReason = 'opener_failed'; throw error; });
      await Promise.race([opening, codePromise.then(() => undefined)]);
      const code = await codePromise;
      stage('exchanging_token');
      const body = new URLSearchParams({ client_id: this.credentials.clientId, code, code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code' });
      if (this.credentials.clientSecret) body.set('client_secret', this.credentials.clientSecret);
      const token = await this.request(tokenEndpoint, { method: 'POST', body }, options.signal);
      if (!token.access_token || !token.refresh_token || !Number.isFinite(Number(token.expires_in)) || Number(token.expires_in) <= 0) throw new Error('Google did not provide usable offline authorization.');
      stage('checking_mailbox');
      const profile = await this.request(`${api}/profile`, { headers: { Authorization: `Bearer ${token.access_token}` } }, options.signal);
      if (typeof profile.emailAddress !== 'string' || profile.emailAddress.toLowerCase() !== options.expectedEmail.toLowerCase()) { failureReason = 'mailbox_mismatch'; throw new Error('Authorized Gmail account does not match the requested mailbox.'); }
      if (this.generation !== generation) throw new Error('Gmail connection cancelled by disconnect.');
      storing = true;
      await this.saveTokens({ accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: Date.now() + Number(token.expires_in) * 1000, email: profile.emailAddress }, generation);
      stage('connected');
      return { email: profile.emailAddress };
    } catch (error) {
      const httpStatus = error instanceof GmailHttpError && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined;
      const reason = options.signal?.aborted || generation !== this.generation ? 'cancelled' : failureReason ?? (storing ? 'token_storage_failed' : httpStatus !== undefined && currentPhase.value === 'exchanging_token' ? 'token_http_error' : httpStatus !== undefined && currentPhase.value === 'checking_mailbox' ? 'mailbox_http_error' : 'authorization_failed');
      update({ phase: 'failed', reason, ...(httpStatus !== undefined ? { httpStatus } : {}) });
      throw error;
    } finally {
      finished = true;
      if (timer) clearTimeout(timer);
      if (abort) options.signal?.removeEventListener('abort', abort);
      server.close(); server.closeAllConnections(); this.connecting = false;
    }
  }

  private async tokens(signal?: AbortSignal, force = false): Promise<StoredTokens> {
    signal?.throwIfAborted();
    const readGeneration = this.generation;
    const value = await this.stored();
    signal?.throwIfAborted();
    if (readGeneration !== this.generation) throw new Error('Gmail disconnected while reading authorization.');
    if (!value) throw new Error('Connect Gmail before checking mail.');
    if (!force && value.expiresAt > Date.now() + 60_000) return value;
    if (!this.refreshPromise) {
      const generation = this.generation;
      const refreshing = (async () => {
        const body = new URLSearchParams({ client_id: this.credentials.clientId, refresh_token: value.refreshToken, grant_type: 'refresh_token' });
        if (this.credentials.clientSecret) body.set('client_secret', this.credentials.clientSecret);
        // Refresh is shared account work. A single job's cancellation must not cancel it.
        const token = await this.request(tokenEndpoint, { method: 'POST', body });
        if (!token.access_token || !Number.isFinite(Number(token.expires_in)) || Number(token.expires_in) <= 0) throw new Error('Google token refresh failed. Reconnect Gmail.');
        const updated = { ...value, accessToken: token.access_token, refreshToken: token.refresh_token ?? value.refreshToken, expiresAt: Date.now() + Number(token.expires_in) * 1000 };
        if (this.generation !== generation) throw new Error('Gmail disconnected during token refresh.');
        await this.saveTokens(updated, generation); return updated;
      })().finally(() => { if (this.refreshPromise === refreshing) this.refreshPromise = undefined; });
      this.refreshPromise = refreshing;
      void refreshing.catch(() => undefined); // All job waiters may have cancelled independently.
    }
    return abortable(this.refreshPromise, signal);
  }

  private async gmailRequest(url: string, signal?: AbortSignal): Promise<Record<string, any>> {
    let tokens = await this.tokens(signal);
    try { return await this.request(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` } }, signal); }
    catch (error) {
      if (!(error instanceof GmailHttpError) || error.status !== 401) throw error;
      tokens = await this.tokens(signal, true);
      return this.request(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` } }, signal);
    }
  }

  async findVerificationMessage(query: GmailMessageQuery): Promise<{ messageId: string; url: string } | null> {
    const recipient = query.recipientEmail ?? query.email;
    const validAddress = (address: string) => /^[^\s@<>(),;]+@[^\s@<>(),;]+\.[^\s@<>(),;]+$/.test(address);
    if (!validAddress(query.email) || !validAddress(recipient) || !query.verificationId || !/^[a-zA-Z0-9_-]+$/.test(query.programId) || !Number.isFinite(query.submittedAt)) throw new Error('Missing or invalid verification mailbox/session information.');
    const tokens = await this.tokens(query.signal);
    if (tokens.email.toLowerCase() !== query.email.toLowerCase()) throw new Error('Connected Gmail does not match the verification email.');
    const candidates: { messageId: string; url: string }[] = [];
    // Gmail's internalDate is assigned by Google's servers while submittedAt
    // comes from the local machine. Allow bounded clock skew; the exact sender,
    // recipient, program and verification ID still bind the message to this run.
    const earliestMessageTime = Math.max(0, query.submittedAt - GMAIL_MESSAGE_CLOCK_SKEW_MS);
    let pageToken: string | undefined;
    // Bounds ensure one polling iteration cannot enumerate an entire mailbox.
    for (let page = 0; page < 5; page++) {
      const params = new URLSearchParams({ q: `from:verify@sheerid.com after:${Math.floor(earliestMessageTime / 1000)}`, maxResults: '100' });
      if (pageToken) params.set('pageToken', pageToken);
      const list = await this.gmailRequest(`${api}/messages?${params}`, query.signal);
      for (const entry of list.messages ?? []) {
        if (typeof entry.id !== 'string' || query.usedMessageIds.includes(entry.id)) continue;
        const message = await this.gmailRequest(`${api}/messages/${encodeURIComponent(entry.id)}?format=full`, query.signal) as unknown as GmailMessage;
        if (message.id !== entry.id || !Number.isFinite(Number(message.internalDate)) || Number(message.internalDate) < earliestMessageTime) continue;
        if (!containsAddress(header(message.payload, 'from'), 'verify@sheerid.com')) continue;
        // Route on the original To recipient. Delivered-To may only name the shared
        // base inbox and must never collapse distinct plus/dot aliases or forwarded students.
        if (!containsAddress(header(message.payload, 'to'), recipient)) continue;
        const urls = matchingVerificationUrls(message.payload, query);
        if (urls.length > 1) throw new Error('Multiple different verification links match this session; manual review required.');
        if (urls.length === 1) candidates.push({ messageId: entry.id, url: urls[0] });
      }
      pageToken = list.nextPageToken;
      if (!pageToken) break;
      if (page === 4) throw new Error('Gmail result limit exceeded; narrow the verification window.');
    }
    if (new Set(candidates.map((candidate) => candidate.url)).size > 1) throw new Error('Conflicting verification messages; manual review required.');
    return candidates[0] ?? null;
  }
}
