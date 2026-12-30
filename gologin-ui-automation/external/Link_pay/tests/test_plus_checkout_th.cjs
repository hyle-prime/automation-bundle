const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'plus_checkout_th.js'), 'utf8');
const endpoint = 'https://chatgpt.com/backend-api/payments/checkout';
const secret = 'PRIVATE_FIXTURE_NEVER_LOG_THIS_VALUE';
const sessionId = 'oaics_00000000000040008000000000000001';
const responseData = () => ({
  tag: 'custom_checkout_session', checkout_ui_mode: 'custom', processor_entity: 'openai_llc',
  checkout_session_id: sessionId, plan_name: 'chatgptplusplan', status: 'open',
  billing_details: { country: 'TH', currency: 'THB' },
  promo_campaign: { promo_campaign_id: 'plus-1-month-free' },
  url: null, client_secret: null, customer_session_client_secret: secret,
  confirm_return_url: 'https://chatgpt.com/checkout/verify?private=' + secret,
  checkout_state: {
    id: sessionId, currency: 'thb', email: secret,
    discountAmounts: [{ percentOff: 100, recurring: { type: 'repeating', durationInMonths: 1 } }],
    total: { total: { minorUnitsAmount: 0 } }
  }
});
const hostedData = () => ({
  ...responseData(), tag: 'checkout_session', checkout_ui_mode: 'hosted',
  checkout_session_id: 'cs_live_mock_session',
  url: 'https://checkout.stripe.com/c/pay/cs_live_mock_session#opaque%2Ffragment'
});
const newAttemptId = '00000000-0000-4000-8000-000000000002';
const requestOptions = () => ({
  method: 'POST', credentials: 'include', referrer: 'https://chatgpt.com/', mode: 'cors',
  headers: { authorization: 'Bearer ' + secret, 'openai-sentinel-token': secret, 'content-type': 'application/json' },
  body: JSON.stringify({
    plan_name: 'chatgptplusplan', billing_details: { country: 'TH', currency: 'THB' },
    promo_campaign: { promo_campaign_id: 'plus-1-month-free', is_coupon_from_query_param: false },
    checkout_source: 'chatgpt_web_merged', entry_point: 'all_plans_pricing_modal',
    checkout_ui_mode: 'custom', purchase_attempt_id: secret, supports_saved_payment_link: true
  })
});
const copiedFetch = (options = requestOptions(), url = endpoint) => `fetch(${JSON.stringify(url)}, ${JSON.stringify(options)});`;
const jsonReply = (data = hostedData(), status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => data });

async function run(input, { origin = 'https://chatgpt.com', response = jsonReply(), uuid = () => newAttemptId } = {}) {
  const logs = [], calls = [];
  let prompts = 0;
  const sandbox = {
    URL, Error, crypto: { randomUUID: uuid }, location: { origin }, window: { prompt: () => { prompts++; return input; } },
    console: Object.fromEntries(['info', 'warn', 'error', 'table'].map(level => [level, (...args) => logs.push({ level, args })])),
    fetch: async (url, options) => { calls.push({ url, options }); if (response instanceof Error) throw response; return response; }
  };
  await vm.runInNewContext(source, sandbox);
  assert.equal(JSON.stringify(logs).includes(secret), false, 'private values leaked into Console');
  return {
    calls, logs, prompts, sandbox,
    links: logs.filter(log => log.args[0] === '[PLUS_TH_STRIPE_V3] LINK STRIPE:'),
    errors: logs.filter(log => log.level === 'error'),
    table: logs.find(log => log.level === 'table')?.args[0]
  };
}

test('custom Response is rejected without making a request or synthesizing any link', async () => {
  const r = await run(JSON.stringify(responseData()));
  assert.equal(r.calls.length, 0);
  assert.equal(r.errors.length, 1);
  assert.equal(r.links.length, 0);
  assert.match(r.errors[0].args[1], /custom\/OAICS/);
  assert.equal(JSON.stringify(r.logs).includes('/checkout/openai_llc/'), false);
});

test('Stripe URL and opaque fragment are preserved exactly with THB/trial metadata', async () => {
  const data = hostedData();
  const r = await run(JSON.stringify(data));
  assert.equal(r.calls.length, 0);
  assert.equal(r.errors.length, 0);
  assert.equal(r.links[0].args[1], data.url);
  assert.equal(r.table.TRA_NGAY_THB, '0.00');
  assert.equal(r.table.GIAM_100_PHAN_TRAM_1_THANG, 'Có trong Response');
});

for (const key of ['url', 'stripe_hosted_url', 'checkout_url']) {
  test('uses supplied hosted URL in ' + key, async () => {
    const r = await run(JSON.stringify({ [key]: 'https://checkout.stripe.com/c/pay/mock' }));
    assert.equal(r.links[0].args[1], 'https://checkout.stripe.com/c/pay/mock');
    assert.equal(r.table.TRA_NGAY_THB, 'Chưa có trong Response');
  });
}

test('requests hosted once with a fresh attempt ID, preserving all other body fields and headers', async () => {
  const options = requestOptions();
  const r = await run(copiedFetch(options));
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, endpoint);
  const originalBody = JSON.parse(options.body);
  const sentBody = JSON.parse(r.calls[0].options.body);
  assert.deepEqual(sentBody, { ...originalBody, checkout_ui_mode: 'hosted', purchase_attempt_id: newAttemptId });
  assert.equal(originalBody.checkout_ui_mode, 'custom');
  assert.equal(r.calls[0].options.headers.authorization, options.headers.authorization);
  assert.equal(r.calls[0].options.headers['openai-sentinel-token'], secret);
  assert.equal(r.calls[0].options.credentials, 'include');
  assert.equal(r.calls[0].options.referrer, options.referrer);
  assert.equal(r.calls[0].options.redirect, 'error');
  assert.equal(r.links.length, 1);
});

test('never executes JavaScript pasted after fetch', async () => {
  const r = await run(copiedFetch() + 'globalThis.executed = true;');
  assert.equal(r.sandbox.executed, undefined);
  assert.equal(r.calls.length, 1);
});

test('await fetch input is supported', async () => {
  assert.equal((await run('await ' + copiedFetch())).links.length, 1);
});

for (const [name, change] of [
  ['wrong plan', d => { d.plan_name = 'chatgptteamplan'; }],
  ['wrong country', d => { d.billing_details.country = 'VN'; }],
  ['wrong currency', d => { d.billing_details.currency = 'VND'; }],
  ['conflicting currency', d => { d.checkout_state.currency = 'usd'; }],
  ['expired session', d => { d.status = 'expired'; }],
  ['missing URL despite Stripe session ID', d => { d.url = null; }],
  ['ChatGPT URL instead of Stripe', d => { d.url = `https://chatgpt.com/checkout/openai_llc/${sessionId}`; }],
  ['untrusted direct URL', d => { d.url = 'https://example.com/pay'; }],
  ['lookalike Stripe domain', d => { d.url = 'https://checkout.stripe.com.evil.example/pay'; }],
  ['non HTTPS direct URL', d => { d.url = 'javascript:alert(1)'; }],
  ['credentials in direct URL', d => { d.url = 'https://user:password@checkout.stripe.com/pay'; }],
  ['nonstandard port', d => { d.url = 'https://checkout.stripe.com:444/pay'; }]
]) {
  test('rejects Response with ' + name, async () => {
    const data = hostedData(); change(data);
    const r = await run(JSON.stringify(data));
    assert.equal(r.errors.length, 1);
    assert.equal(r.links.length, 0);
    assert.equal(r.calls.length, 0);
  });
}

for (const [name, change] of [
  ['other plan', d => { d.plan_name = 'chatgptteamplan'; }],
  ['other country', d => { d.billing_details.country = 'VN'; }],
  ['other currency', d => { d.billing_details.currency = 'VND'; }],
  ['missing promo', d => { delete d.promo_campaign; }]
]) {
  test('does not send original request with ' + name, async () => {
    const options = requestOptions(), body = JSON.parse(options.body); change(body); options.body = JSON.stringify(body);
    const r = await run(copiedFetch(options));
    assert.equal(r.calls.length, 0); assert.equal(r.errors.length, 1);
  });
}

test('wrong origin rejected before prompt or request', async () => {
  const r = await run(copiedFetch(), { origin: 'https://example.com' });
  assert.equal(r.prompts, 0); assert.equal(r.calls.length, 0); assert.equal(r.errors.length, 1);
});

for (const url of ['https://example.com/checkout', endpoint + '?other=1', 'https://user:pass@chatgpt.com/backend-api/payments/checkout']) {
  test('rejects endpoint ' + new URL(url).hostname + ' with unexpected URL components', async () => {
    const r = await run(copiedFetch(requestOptions(), url));
    assert.equal(r.calls.length, 0); assert.equal(r.errors.length, 1);
  });
}

test('cancellation does not send a request', async () => {
  const r = await run(null); assert.equal(r.calls.length, 0); assert.equal(r.errors.length, 0);
});
test('invalid Response JSON does not leak parser input', async () => {
  const r = await run('{"value":' + secret); assert.equal(r.calls.length, 0); assert.equal(r.errors.length, 1);
});
test('HTTP failure never prints a returned URL or retries', async () => {
  const r = await run(copiedFetch(), { response: jsonReply({ url: 'https://checkout.stripe.com/mock', detail: secret }, 400) });
  assert.equal(r.calls.length, 1); assert.equal(r.errors.length, 1); assert.equal(r.links.length, 0);
});
test('network failure is not retried and its raw message is not printed', async () => {
  const r = await run(copiedFetch(), { response: new Error(secret) });
  assert.equal(r.calls.length, 1); assert.equal(r.errors.length, 1); assert.equal(r.links.length, 0);
});
test('non JSON HTTP success is not retried and parser data is hidden', async () => {
  const r = await run(copiedFetch(), { response: { ok: true, status: 200, json: async () => { throw new Error(secret); } } });
  assert.equal(r.calls.length, 1); assert.equal(r.errors.length, 1); assert.equal(r.links.length, 0);
});
test('unknown trial and missing total are not described as free', async () => {
  const data = hostedData(); delete data.checkout_state;
  const r = await run(JSON.stringify(data));
  assert.equal(r.links.length, 1); assert.equal(r.table.TRA_NGAY_THB, 'Chưa có trong Response');
  assert.equal(r.table.GIAM_100_PHAN_TRAM_1_THANG, 'Chưa xác minh từ Response');
});
test('nonnull amount field is not coerced to zero or printed raw', async () => {
  const data = hostedData(); data.checkout_state.total.total.minorUnitsAmount = null;
  assert.equal((await run(JSON.stringify(data))).table.TRA_NGAY_THB, 'Chưa có trong Response');
});

test('server custom response to hosted request is not treated as Stripe success or retried', async () => {
  const r = await run(copiedFetch(), { response: jsonReply(responseData()) });
  assert.equal(r.calls.length, 1); assert.equal(r.links.length, 0); assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].args[1], /custom\/OAICS/);
});
test('finds real Stripe URL even when another field contains ChatGPT URL', async () => {
  const data = hostedData();
  data.stripe_hosted_url = data.url; data.url = `https://chatgpt.com/checkout/openai_llc/${sessionId}`;
  assert.equal((await run(JSON.stringify(data))).links[0].args[1], data.stripe_hosted_url);
});
test('missing UUID generator prevents sending an altered request', async () => {
  const r = await run(copiedFetch(), { uuid: null });
  assert.equal(r.calls.length, 0); assert.equal(r.links.length, 0); assert.equal(r.errors.length, 1);
});
test('does not add purchase_attempt_id if original request did not have it', async () => {
  const options = requestOptions(), body = JSON.parse(options.body); delete body.purchase_attempt_id; options.body = JSON.stringify(body);
  const r = await run(copiedFetch(options), { uuid: null });
  const sent = JSON.parse(r.calls[0].options.body);
  assert.equal(sent.checkout_ui_mode, 'hosted'); assert.equal(Object.hasOwn(sent, 'purchase_attempt_id'), false);
});
test('old Response JSON with only a cs_live ID cannot yield an invented Stripe URL', async () => {
  const r = await run(JSON.stringify({ checkout_session_id: 'cs_live_mock_session' }));
  assert.equal(r.calls.length, 0); assert.equal(r.links.length, 0); assert.equal(r.errors.length, 1);
});
