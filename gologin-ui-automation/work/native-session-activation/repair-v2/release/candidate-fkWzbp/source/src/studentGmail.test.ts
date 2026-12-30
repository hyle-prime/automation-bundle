import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GmailOAuthClient, type SecretStore } from './core/studentGmail.js';

function store(initial: string | null = null): SecretStore & { value: string | null } {
  return { value: initial, async read() { return this.value; }, async write(value) { this.value = value; }, async remove() { this.value = null; } };
}
function response(value: unknown) { return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } }); }
const mailbox = 'student@example.com';
const saved = (expired = false) => JSON.stringify({ accessToken: 'access', refreshToken: 'refresh', expiresAt: expired ? 0 : Date.now() + 3600000, email: mailbox });
const query = { email: mailbox, verificationId: 'session123', programId: 'program123', submittedAt: 1000, usedMessageIds: [] as string[] };
const link = 'https://services.sheerid.com/verify/program123/?verificationId=session123&emailToken=example';
function message(id: string, url = link, date = '2000', recipient = mailbox) {
  return { id, internalDate: date, payload: { headers: [{ name: 'From', value: 'SheerID <verify@sheerid.com>' }, { name: 'To', value: recipient }], mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/html', body: { data: Buffer.from(`<a href="${url.replace(/&/g, '&amp;')}">Finish</a>`).toString('base64url') } }] } };
}
test('OAuth validates state, uses PKCE, checks mailbox and stores offline tokens', async () => {
  const secrets = store();
  let challenge = '';
  const client = new GmailOAuthClient({ clientId: 'example-client' }, secrets, (async (url, init) => {
    if (String(url).includes('/token')) {
      const params = init!.body as URLSearchParams;
      assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'), challenge);
      return response({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
    }
    return response({ emailAddress: mailbox });
  }) as typeof fetch);
  await client.connect({ expectedEmail: mailbox, openAuthorizationUrl: async (value) => {
    const url = new URL(value); challenge = url.searchParams.get('code_challenge')!;
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly');
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    assert.equal(callback.hostname, '127.0.0.1');
    callback.search = new URLSearchParams({ code: 'testcode', state: url.searchParams.get('state')! }).toString();
    assert.equal((await fetch(callback)).status, 200);
  } });
  assert.deepEqual(await client.status(), { connected: true, email: mailbox });
  await client.disconnect(); assert.deepEqual(await client.status(), { connected: false });
});
test('state mismatch, OAuth cancellation and timeout never store authorization', async () => {
  const secrets = store();
  // The loopback round-trip needs its own budget; the separate timeout case below
  // remains short and does not compete with callback delivery under suite load.
  const client = new GmailOAuthClient({ clientId: 'example-client' }, secrets, fetch, 2000);
  await assert.rejects(client.connect({ expectedEmail: mailbox, openAuthorizationUrl: async (value) => {
    const callback = new URL(new URL(value).searchParams.get('redirect_uri')!);
    callback.search = 'code=testcode&state=wrong'; await fetch(callback);
  } }), /state mismatch/);
  const timeoutClient = new GmailOAuthClient({ clientId: 'example-client' }, secrets, fetch, 40);
  await assert.rejects(timeoutClient.connect({ expectedEmail: mailbox, openAuthorizationUrl: async () => {} }), /timed out/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.connect({ expectedEmail: mailbox, signal: controller.signal, openAuthorizationUrl: async () => {} }));
  assert.equal(secrets.value, null);
});
test('expired token refreshes, Gmail MIME matching rejects wrong session, recipient, date, host and reused id', async () => {
  const secrets = store(saved(true)); let refreshed = 0;
  const messages = [message('good'), message('old', link, '-1'), message('recipient', link, '2000', 'other@example.com'), message('session', link.replace('session123', 'other')), message('host', link.replace('services.sheerid.com', 'services.sheerid.com.evil.test')), message('used')];
  const client = new GmailOAuthClient({ clientId: 'client' }, secrets, (async (url, init) => {
    if (String(url).includes('/token')) { refreshed++; return response({ access_token: 'fresh', expires_in: 3600 }); }
    assert.equal((init!.headers as { Authorization: string }).Authorization, 'Bearer fresh');
    if (String(url).includes('/messages?')) return response({ messages: messages.map(({ id }) => ({ id })) });
    return response(messages.find(({ id }) => String(url).includes(`/messages/${id}?`)));
  }) as typeof fetch);
  assert.deepEqual(await client.findVerificationMessage({ ...query, usedMessageIds: ['used'] }), { messageId: 'good', url: link });
  assert.equal(refreshed, 1);
  await assert.rejects(client.findVerificationMessage({ ...query, email: 'wrong@example.com' }), /does not match/);
});
test('exact verification mail tolerates bounded Gmail versus local clock skew', async () => {
  const skewed = message('skewed',link,'70000');
  let search = '';
  const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async value => {
    if (String(value).includes('/messages?')) { search = new URL(String(value)).searchParams.get('q') ?? ''; return response({ messages: [{ id: 'skewed' }] }); }
    return response(skewed);
  }) as typeof fetch);
  assert.deepEqual(await client.findVerificationMessage({ ...query,submittedAt: 100000 }),{ messageId: 'skewed',url: link });
  assert.equal(search,'from:verify@sheerid.com after:40');
});
test('verification mail outside the clock-skew window remains excluded', async () => {
  const stale = message('stale',link,'39999');
  const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async value => String(value).includes('/messages?') ? response({ messages: [{ id: 'stale' }] }) : response(stale)) as typeof fetch);
  assert.equal(await client.findVerificationMessage({ ...query,submittedAt: 100000 }),null);
});
test('multiple distinct links for same session require review', async () => {
  const messages = [message('one'), message('two', link + '2')];
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async (url) => String(url).includes('/messages?') ? response({ messages: messages.map(({ id }) => ({ id })) }) : response(messages.find(({ id }) => String(url).includes(`/messages/${id}?`)))) as typeof fetch);
  await assert.rejects(client.findVerificationMessage(query), /Conflicting/);
});
test('401 refreshes authorization exactly once and persistent authorization failure surfaces', async () => {
  let calls = 0, refreshes = 0;
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async (url) => {
    if (String(url).includes('/token')) { refreshes++; return response({ access_token: 'fresh', expires_in: 3600 }); }
    calls++;
    return new Response('{}', { status: 401 });
  }) as typeof fetch);
  await assert.rejects(client.findVerificationMessage(query), /HTTP 401/);
  assert.equal(refreshes, 1); assert.equal(calls, 2);
});
test('authorization timeout also bounds a browser opener which never resolves', async () => {
  const client = new GmailOAuthClient({ clientId: 'client' }, store(), fetch, 30);
  await assert.rejects(client.connect({ expectedEmail: mailbox, openAuthorizationUrl: () => new Promise(() => {}) }), /timed out/);
});
test('OAuth account mismatch cannot replace the stored mailbox', async () => {
  const initial = saved();
  const secrets = store(initial);
  const client = new GmailOAuthClient({ clientId: 'client' }, secrets, (async (url) => String(url).includes('/token') ? response({ access_token: 'fresh', refresh_token: 'new', expires_in: 3600 }) : response({ emailAddress: 'other@example.com' })) as typeof fetch);
  await assert.rejects(client.connect({ expectedEmail: mailbox, openAuthorizationUrl: async (value) => {
    const authorization = new URL(value), callback = new URL(authorization.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({ code: 'code', state: authorization.searchParams.get('state')! }).toString();
    await fetch(callback);
  } }), /does not match/);
  assert.equal(secrets.value, initial);
});
test('duplicate verificationId parameters cannot match, even when first value is correct', async () => {
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async (url) => String(url).includes('/messages?') ? response({ messages: [{ id: 'duplicate' }] }) : response(message('duplicate', link + '&verificationId=other'))) as typeof fetch);
  assert.equal(await client.findVerificationMessage(query), null);
});

test('result notification for the same session never conflicts with the actual email verification link', async () => {
  const resultLink = link.replace('&emailToken=example','&rr=notification');
  const client = new GmailOAuthClient({clientId:'client'},store(saved()),(async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/messages')) return response({messages:[{id:'result'},{id:'verification'}]});
    return response(path.endsWith('/result') ? message('result',resultLink,'3000') : message('verification',link));
  }) as typeof fetch);
  assert.deepEqual(await client.findVerificationMessage(query),{messageId:'verification',url:link});
});

test('missing, empty or repeated email tokens cannot be chosen as verification mail', async () => {
  for (const url of [link.replace('&emailToken=example',''),link.replace('emailToken=example','emailToken='),link+'&emailToken=other']) {
    const client=new GmailOAuthClient({clientId:'client'},store(saved()),(async request=>String(request).includes('/messages?')?response({messages:[{id:'invalid'}]}):response(message('invalid',url))) as typeof fetch);
    assert.equal(await client.findVerificationMessage(query),null);
  }
});
test('identical matching links in multiple emails are accepted without choosing an unrelated newer message', async () => {
  const messages = [message('unrelatedNewer', link, '9000', 'other@example.com'), message('one'), message('two')];
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async (url) => String(url).includes('/messages?') ? response({ messages: messages.map(({ id }) => ({ id })) }) : response(messages.find(({ id }) => String(url).includes(`/messages/${id}?`)))) as typeof fetch);
  assert.deepEqual(await client.findVerificationMessage(query), { messageId: 'one', url: link });
});
test('refresh failure leaves existing authorization intact and never checks mail', async () => {
  const original = saved(true), secrets = store(original); let calls = 0;
  const client = new GmailOAuthClient({ clientId: 'client' }, secrets, (async (url) => {
    calls++; assert.match(String(url), /oauth2\.googleapis\.com\/token/);
    return new Response('{"error":"invalid_grant"}', { status: 400 });
  }) as typeof fetch);
  await assert.rejects(client.findVerificationMessage(query), /HTTP 400/);
  assert.equal(calls, 1); assert.equal(secrets.value, original);
});

const immediate = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

test('2 to 32 concurrent jobs preserve unique session matching and cap API calls at two', async () => {
  for (const count of [2, 8, 32]) {
    let active = 0, maximum = 0;
    const messages = Array.from({ length: count }, (_, n) => message(`mail${n}`, link.replace('session123', `session${n}`)));
    const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async (url) => {
      active++; maximum = Math.max(maximum,active);
      try {
        await immediate();
        const u = new URL(String(url));
        return u.pathname.endsWith('/messages') ? response({ messages: messages.map(({ id }) => ({ id })) }) : response(messages.find(({ id }) => u.pathname.endsWith(`/messages/${id}`)));
      } finally { active--; }
    }) as typeof fetch);
    const results = await Promise.all(messages.map((_, n) => client.findVerificationMessage({ ...query, verificationId: `session${n}` })));
    assert.deepEqual(results.map(result => result?.messageId), messages.map(({ id }) => id));
    assert.ok(maximum <= 2); assert.equal(active,0);
  }
});

test('one refresh caller can abort while another finishes the single shared refresh', async () => {
  const refresh = deferred<Response>(); const entered = deferred<void>(); let refreshes = 0;
  const secrets = store(saved(true)); const controller = new AbortController();
  const client = new GmailOAuthClient({ clientId: 'client' }, secrets, (async (url, init) => {
    if (String(url).includes('/token')) { refreshes++; entered.resolve(); assert.ok(!init?.signal?.aborted); return refresh.promise; }
    return response({ messages: [] });
  }) as typeof fetch);
  const first = client.findVerificationMessage({ ...query, signal: controller.signal });
  const rejected = assert.rejects(first);
  await entered.promise;
  const second = client.findVerificationMessage(query);
  controller.abort(); await rejected;
  refresh.resolve(response({ access_token: 'fresh', expires_in: 3600 }));
  assert.equal(await second,null); assert.equal(refreshes,1);
  assert.equal(JSON.parse(secrets.value!).accessToken,'fresh');
});

test('aborting a queued reader removes it without consuming or leaking a permit', async () => {
  const release = deferred<void>(); let started = 0, active = 0, maximum = 0;
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async () => {
    started++; active++; maximum = Math.max(maximum,active);
    await release.promise; active--; return response({ messages: [] });
  }) as typeof fetch);
  const first = client.findVerificationMessage(query), second = client.findVerificationMessage(query);
  while (started < 2) await immediate();
  const controller = new AbortController();
  const queued = client.findVerificationMessage({ ...query, signal: controller.signal });
  const rejected = assert.rejects(queued); await immediate(); controller.abort(); await rejected;
  const last = client.findVerificationMessage(query); release.resolve();
  assert.deepEqual(await Promise.all([first,second,last]),[null,null,null]);
  assert.equal(started,3); assert.equal(maximum,2);
  assert.equal(await client.findVerificationMessage(query),null);
});

test('readonly 429 and transient gateway errors retry at most twice; OAuth POST never retries', async () => {
  for (const status of [429,502,503]) {
    let calls = 0;
    const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async () => {
      calls++; return new Response('{}',{ status, headers: { 'Retry-After': '0' } });
    }) as typeof fetch);
    await assert.rejects(client.findVerificationMessage(query),new RegExp(`HTTP ${status}`));
    assert.equal(calls,3);
  }
  let posts = 0;
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved(true)), (async () => { posts++; return new Response('{}',{ status: 503 }); }) as typeof fetch);
  await assert.rejects(client.findVerificationMessage(query),/HTTP 503/); assert.equal(posts,1);
});

test('disconnect stops backoff, active and queued jobs and cannot restore a late refreshed token', async () => {
  let calls = 0;
  const client = new GmailOAuthClient({ clientId: 'client' }, store(saved()), (async () => {
    calls++; return new Response('{}',{ status: 429, headers: { 'Retry-After': '60' } });
  }) as typeof fetch);
  const jobs = Array.from({ length: 8 }, () => client.findVerificationMessage(query));
  const settled = Promise.allSettled(jobs);
  while (calls < 2) await immediate();
  await client.disconnect();
  assert.ok((await settled).every(result => result.status === 'rejected')); assert.ok(calls <= 8);
  const late = deferred<Response>(); const entered = deferred<void>(); const secrets = store(saved(true));
  const refreshing = new GmailOAuthClient({ clientId: 'client' }, secrets, (async () => { entered.resolve(); return late.promise; }) as typeof fetch);
  const job = refreshing.findVerificationMessage(query); const rejected = assert.rejects(job);
  await entered.promise; await refreshing.disconnect(); late.resolve(response({ access_token: 'late', expires_in: 3600 }));
  await rejected; assert.equal(secrets.value,null);
});

test('disconnect is serialized after an already-running secret write so refreshed tokens cannot reappear', async () => {
  const started = deferred<void>(), finish = deferred<void>();
  const secrets = store(saved(true));
  secrets.write = async function(value) { started.resolve(); await finish.promise; this.value = value; };
  const client = new GmailOAuthClient({ clientId: 'client' }, secrets, (async () => response({ access_token: 'fresh', expires_in: 3600 })) as typeof fetch);
  const job = client.findVerificationMessage(query), rejected = assert.rejects(job);
  await started.promise;
  const disconnected = client.disconnect(); finish.resolve();
  await Promise.all([rejected,disconnected]); assert.equal(secrets.value,null);
});

test('2 to 32 alias jobs in one base mailbox keep exact routes with out-of-order and newer unrelated mail', async () => {
  for (const count of [2,8,32]) {
    const aliases = Array.from({ length: count },(_,n) => `student+job${n}@example.com`);
    const messages = aliases.map((alias,n) => {
      const item = message(`alias${n}`,link.replace('session123',`session${n}`),'2000',`Student ${n} <${alias}>`);
      item.payload.headers.push({ name: 'Delivered-To',value: mailbox }); return item;
    }).reverse();
    messages.unshift(message('newerWrongRecipient',link.replace('session123','session0'),'9000',aliases[1]),message('newerWrongSession',link.replace('session123','wrongSession'),'10000',aliases[0]));
    const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async url => {
      const u = new URL(String(url));
      return u.pathname.endsWith('/messages') ? response({ messages: messages.map(({ id }) => ({ id })) }) : response(messages.find(({ id }) => u.pathname.endsWith(`/messages/${id}`)));
    }) as typeof fetch);
    const result = await Promise.all(aliases.map((recipientEmail,n) => client.findVerificationMessage({ ...query,recipientEmail,verificationId: `session${n}` })));
    assert.deepEqual(result.map(item => item?.messageId),aliases.map((_,n) => `alias${n}`));
  }
});

test('same alias can route separate verification IDs while base Delivered-To never substitutes another To alias', async () => {
  const alias = 'student+alpha@example.com';
  const messages = [message('wrongAlias',link,'9000','student+beta@example.com'),message('first',link,'2000',alias),message('second',link.replace('session123','secondSession'),'3000',alias)];
  for (const item of messages) item.payload.headers.push({ name: 'Delivered-To',value: mailbox });
  const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async url => String(url).includes('/messages?') ? response({ messages: messages.map(({ id }) => ({ id })) }) : response(messages.find(({ id }) => String(url).includes(`/messages/${id}?`)))) as typeof fetch);
  const [first,second,base] = await Promise.all([
    client.findVerificationMessage({ ...query,recipientEmail: alias }),
    client.findVerificationMessage({ ...query,recipientEmail: alias,verificationId: 'secondSession' }),
    client.findVerificationMessage(query)
  ]);
  assert.equal(first?.messageId,'first'); assert.equal(second?.messageId,'second'); assert.equal(base,null);
});

test('recipient matching ignores case only, preserves plus and dots, and allows explicit school forwarding', async () => {
  const cases = [
    { to: 'Student <STUDENT+ALPHA@EXAMPLE.COM>, Other <other@example.com>',expected: 'student+alpha@example.com',matches: true },
    { to: 'student@example.com',expected: 'student+alpha@example.com',matches: false },
    { to: 'student+beta@example.com',expected: 'student+alpha@example.com',matches: false },
    { to: 's.tudent@example.com',expected: 'student@example.com',matches: false },
    { to: 'student@school.edu',expected: 'student@school.edu',matches: true }
  ];
  for (const item of cases) {
    const mail = message('candidate',link,'2000',item.to); mail.payload.headers.push({ name: 'Delivered-To',value: mailbox });
    const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async url => String(url).includes('/messages?') ? response({ messages: [{ id: 'candidate' }] }) : response(mail)) as typeof fetch);
    const result = await client.findVerificationMessage({ ...query,recipientEmail: item.expected });
    assert.equal(result?.messageId ?? null,item.matches ? 'candidate' : null);
  }
});

test('invalid recipient routing addresses fail before any Gmail API call', async () => {
  let calls = 0;
  const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async () => { calls++; return response({ messages: [] }); }) as typeof fetch);
  for (const recipientEmail of ['', 'student+alpha@example.com,other@example.com','<student@example.com>','student@example.com\nBcc:other@example.com']) await assert.rejects(client.findVerificationMessage({ ...query,recipientEmail }),/invalid/);
  assert.equal(calls,0);
});

test('plain-text wrappers deduplicate the HTML link while balanced and encoded URL punctuation stays intact', async () => {
  for (const [plain,url] of [
    [`(${link})`,link], [`[${link}]`,link], [`((${link}))`,link],
    [`(${link}&note=(balanced))`,`${link}&note=(balanced)`],
    [`(${link}&note=%28encoded%29)`,`${link}&note=%28encoded%29`],
    [`${link})`,`${link})`], [`${link}.`,`${link}.`]
  ]) {
    const mail = message('candidate',url);
    mail.payload.parts.push({ mimeType: 'text/plain',body: { data: Buffer.from(plain).toString('base64url') } });
    const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async value => String(value).includes('/messages?') ? response({ messages: [{ id: 'candidate' }] }) : response(mail)) as typeof fetch);
    assert.deepEqual(await client.findVerificationMessage(query),{ messageId: 'candidate',url });
  }
});
test('wrapper normalization never hides genuine different email tokens across MIME parts', async () => {
  const mail = message('conflict');
  mail.payload.parts.push({ mimeType: 'text/plain',body: { data: Buffer.from(`(${link}different)`).toString('base64url') } });
  const client = new GmailOAuthClient({ clientId: 'client' },store(saved()),(async value => String(value).includes('/messages?') ? response({ messages: [{ id: 'conflict' }] }) : response(mail)) as typeof fetch);
  await assert.rejects(client.findVerificationMessage(query),/Multiple different verification links/);
});

async function finishAuthorization(value: string, state?: string, error?: string) {
  const auth = new URL(value), callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.search = new URLSearchParams({ state: state ?? auth.searchParams.get('state')!,...(error ? { error } : { code: 'secret-code-canary' }) }).toString();
  await fetch(callback);
}
test('safe authorization diagnostics report each successful phase and return an independent copy', async () => {
  const phases: string[] = [];
  let client!: GmailOAuthClient;
  client = new GmailOAuthClient({ clientId: 'client',clientSecret: 'secret-client-canary' },store(),(async url => {
    phases.push(client.authorizationDiagnostic().phase);
    return String(url).includes('/token') ? response({ access_token: 'secret-access-canary',refresh_token: 'secret-refresh-canary',expires_in: 3600 }) : response({ emailAddress: mailbox });
  }) as typeof fetch);
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'idle' });
  await client.connect({ expectedEmail: mailbox,openAuthorizationUrl: async value => {
    assert.equal(client.authorizationDiagnostic().phase,'opening_authorization');
    await finishAuthorization(value);
  } });
  assert.deepEqual(phases,['exchanging_token','checking_mailbox']);
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'connected' });
  const copy = client.authorizationDiagnostic(); copy.phase = 'failed';
  assert.equal(client.authorizationDiagnostic().phase,'connected');
  assert.doesNotMatch(JSON.stringify(client.authorizationDiagnostic()),/secret|https:|token|@/);
  await client.disconnect(); assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'idle' });
});
test('authorization failure diagnostics expose finite reasons and HTTP status without original secrets', async () => {
  for (const scenario of ['opener','state','denied','token','mailbox','mismatch','storage'] as const) {
    const secrets = store();
    if (scenario === 'storage') secrets.write = async () => { throw new Error('secret-storage-canary'); };
    const client = new GmailOAuthClient({ clientId: 'client' },secrets,(async url => {
      if (String(url).includes('/token')) return scenario === 'token' ? new Response('secret-body',{ status: 400 }) : response({ access_token: 'secret-access',refresh_token: 'secret-refresh',expires_in: 3600 });
      return scenario === 'mailbox' ? new Response('secret-body',{ status: 403 }) : response({ emailAddress: scenario === 'mismatch' ? 'secret-mailbox@example.com' : mailbox });
    }) as typeof fetch,100);
    await assert.rejects(client.connect({ expectedEmail: mailbox,openAuthorizationUrl: async value => {
      if (scenario === 'opener') throw new Error('secret-url-canary');
      await finishAuthorization(value,scenario === 'state' ? 'wrong' : undefined,scenario === 'denied' ? 'access_denied' : undefined);
    } }));
    const reasons = { opener: 'opener_failed',state: 'callback_invalid_state',denied: 'authorization_denied',token: 'token_http_error',mailbox: 'mailbox_http_error',mismatch: 'mailbox_mismatch',storage: 'token_storage_failed' };
    assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'failed',reason: reasons[scenario],...(scenario === 'token' ? { httpStatus: 400 } : scenario === 'mailbox' ? { httpStatus: 403 } : {}) });
    assert.doesNotMatch(JSON.stringify(client.authorizationDiagnostic()),/secret|https:|@/);
  }
});
test('callback timeout, cancellation and late opener cannot overwrite a newer disconnected diagnostic', async () => {
  const late = deferred<void>();
  const client = new GmailOAuthClient({ clientId: 'client' },store(),fetch,30);
  await assert.rejects(client.connect({ expectedEmail: mailbox,openAuthorizationUrl: () => late.promise }),/timed out/);
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'failed',reason: 'callback_timeout' });
  await client.disconnect(); late.resolve(); await immediate();
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'idle' });
  const controller = new AbortController(); controller.abort('secret-abort-canary');
  await assert.rejects(client.connect({ expectedEmail: mailbox,signal: controller.signal,openAuthorizationUrl: async () => {} }));
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'failed',reason: 'cancelled' });
});
test('late opener completion leaves callback timeout failed and awaiting callback is visible before failure', async () => {
  const late = deferred<void>();
  const client = new GmailOAuthClient({ clientId: 'client' },store(),fetch,30);
  await assert.rejects(client.connect({ expectedEmail: mailbox,openAuthorizationUrl: () => late.promise }),/timed out/);
  late.resolve(); await immediate();
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'failed',reason: 'callback_timeout' });
  const opened = deferred<void>(), abort = new AbortController();
  const pending = client.connect({ expectedEmail: mailbox,signal: abort.signal,openAuthorizationUrl: async () => { opened.resolve(); } });
  const rejected = assert.rejects(pending);
  await opened.promise; await immediate();
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'awaiting_callback' });
  abort.abort(); await rejected;
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'failed',reason: 'cancelled' });
});
test('a late opener rejection after a valid callback cannot relabel a token HTTP failure', async () => {
  const tokenStarted = deferred<void>(), tokenResponse = deferred<Response>();
  let rejectOpener!: (reason: Error) => void;
  const client = new GmailOAuthClient({ clientId: 'client' },store(),(async () => { tokenStarted.resolve(); return tokenResponse.promise; }) as typeof fetch);
  const connected = client.connect({ expectedEmail: mailbox,openAuthorizationUrl: value => {
    void finishAuthorization(value);
    return new Promise<void>((_resolve,reject) => { rejectOpener = reject; });
  } });
  const rejected = assert.rejects(connected,/HTTP 400/);
  await tokenStarted.promise; rejectOpener(new Error('secret-late-opener-canary')); await immediate();
  tokenResponse.resolve(new Response('{}',{ status: 400 })); await rejected;
  assert.deepEqual(client.authorizationDiagnostic(),{ phase: 'failed',reason: 'token_http_error',httpStatus: 400 });
});
