import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, generateKeyPairSync, sign, webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import { encodeWorkerProof } from './noiWorkerProofCodec.mjs';

const require = createRequire(import.meta.url);
const ownerVerifier = require('../../../noi-helper-integration-trial/extension/noi-native-owner-bind.js');
const commandVerifier = require('../../../noi-helper-integration-trial/extension/noi-native-command.js');
const scopeVerifier = require('../../../noi-helper-integration-trial/extension/noi-native-scope.js');
const id = 'a'.repeat(32);
const requestId = '01234567-89ab-4cde-8fab-0123456789ab';

function fixture() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const context = {
    owner: { profileId: 'b'.repeat(24), operationId: 'op-1', generation: 1, ownerRevision: 3 },
    claim: { nonce: 'c'.repeat(48), attemptId: 'd'.repeat(48), tabId: 3, documentId: 'document-1' },
    session: { clientId: 'e'.repeat(32), hello: ecdh.getPublicKey('hex') }
  };
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const helperClaim = { ...context.claim, bootstrapAttemptId: context.claim.attemptId };
  const signed = (action, commandId = id, lifetime = 4000) => {
    const encoded = encodeWorkerProof({ context, action, id: commandId, expiresAt: Date.now() + lifetime });
    return { ...encoded.message, signature: sign('sha256', encoded.transcript, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('hex') };
  };
  return { context, helperClaim, spki, signed };
}

test('messages from the bounded codec verify with the actual Helper receivers', async () => {
  const f = fixture(), controller = new AbortController();
  let bound = 0, dispatched = 0;
  const owner = ownerVerifier.create({ cryptoApi: webcrypto, spki: f.spki,
    async bind() { bound++; return true; } });
  const receiver = commandVerifier.create({ cryptoApi: webcrypto, spki: f.spki,
    async authorize() { return true; }, async dispatch() { dispatched++; return { state: 'ACCEPTED' }; } });
  const bind = f.signed({ op: 'owner-bind' });
  assert.equal((await owner.receive(bind, f.helperClaim, f.context.session, controller.signal)).state, 'ACCEPTED');
  assert.equal((await owner.receive(bind, f.helperClaim, f.context.session, controller.signal)).state, 'REJECTED');
  for (const [index, op] of ['initial-proxy', 'proxy-status', 'proxy-route'].entries()) {
    const message = f.signed({ op, requestId }, (index + 1).toString(16).padStart(32, '0'));
    assert.equal((await receiver.receive(message, f.helperClaim, f.context.session, controller.signal)).state, 'ACCEPTED');
  }
  const nav = f.signed({ op: 'navigation-fenced', requestId, revision: 'f'.repeat(64) }, '9'.repeat(32));
  assert.equal((await receiver.receive({ ...nav, revision: '0'.repeat(64) }, f.helperClaim, f.context.session, controller.signal)).state, 'REJECTED');
  assert.equal((await receiver.receive(nav, f.helperClaim, f.context.session, controller.signal)).state, 'ACCEPTED');
  assert.equal(bound, 1);
  assert.equal(dispatched, 4);
});

test('scope proof interoperates with the actual challenge receiver', async () => {
  const f = fixture(), controller = new AbortController();
  let verifier;
  const port = { postMessage(message) {
    const proof = f.signed({ op: 'scope-probe', probeId: message.probeId }, message.probeId, 800);
    void verifier.receive(proof);
  } };
  verifier = scopeVerifier.create({ port, cryptoApi: webcrypto, spki: f.spki,
    claim: f.helperClaim, session: f.context.session, signal: controller.signal });
  assert.equal(await verifier.probe(f.context.owner), true);
  controller.abort();
});

test('unknown, malformed, overlong or arbitrary signing inputs are refused', () => {
  const f = fixture(), now = Date.now(), make = (action, overrides = {}) =>
    encodeWorkerProof({ context: f.context, action, id, expiresAt: now + 4000, now, ...overrides });
  assert.throws(() => make({ op: 'sign', bytes: 'anything' }));
  assert.throws(() => make({ op: 'owner-bind', bytes: 'anything' }));
  assert.throws(() => make({ op: 'proxy-status', requestId: 'bad' }));
  assert.throws(() => make({ op: 'navigation-fenced', requestId, revision: 'wrong' }));
  assert.throws(() => make({ op: 'scope-probe', probeId: '0'.repeat(32) }, { expiresAt: now + 500 }));
  assert.throws(() => make({ op: 'scope-probe', probeId: id }, { expiresAt: now + 1001 }));
  assert.throws(() => make({ op: 'owner-bind' }, { expiresAt: now + 5001 }));
  assert.throws(() => make({ op: 'owner-bind' }, { expiresAt: now }));
  assert.throws(() => make({ op: 'owner-bind' }, { context: { ...f.context, session: { ...f.context.session, hello: '04' + '0'.repeat(128) } } }));
  assert.throws(() => make({ op: 'owner-bind' }, { context: { ...f.context, extra: true } }));
});
