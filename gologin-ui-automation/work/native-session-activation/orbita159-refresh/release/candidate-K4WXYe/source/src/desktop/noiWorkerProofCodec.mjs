// Narrow, domain-separated encoding for the Helper's trial native protocol.
// This is deliberately not a signing API and grants no authority by itself.
import { ECDH } from 'node:crypto';

const origin = 'chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb';
const hex = (value, size) => typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value);
const exact = (value, keys) => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const point = value => {
  try { return hex(value, 130) && value.startsWith('04') &&
    ECDH.convertKey(value, 'prime256v1', 'hex', 'hex', 'uncompressed') === value; }
  catch { return false; }
};

/**
 * Encode only the supported worker messages. All context is supplied by a
 * trusted, separately fenced owner/session; this function does not validate
 * that the owner or browser is still live. The caller must do so at dispatch.
 */
export function encodeWorkerProof({ context, action, id, expiresAt, now = Date.now() }) {
  if (!exact(context, ['owner', 'claim', 'session'])) throw new Error('Invalid worker context');
  const { owner, claim, session } = context;
  if (!exact(owner, ['profileId', 'operationId', 'generation', 'ownerRevision']) ||
      !hex(owner.profileId, 24) || typeof owner.operationId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(owner.operationId) ||
      !Number.isSafeInteger(owner.generation) || owner.generation < 0 ||
      !Number.isSafeInteger(owner.ownerRevision) || owner.ownerRevision < 1 ||
      !exact(claim, ['nonce', 'attemptId', 'tabId', 'documentId']) ||
      !hex(claim.nonce, 48) || !hex(claim.attemptId, 48) ||
      !Number.isSafeInteger(claim.tabId) || claim.tabId < 0 ||
      typeof claim.documentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(claim.documentId) ||
      !exact(session, ['clientId', 'hello']) || !hex(session.clientId, 32) || !point(session.hello) ||
      !hex(id, 32) || !Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new Error('Invalid worker context');
  }

  const isScope = exact(action, ['op', 'probeId']) && action.op === 'scope-probe';
  if (isScope) {
    if (action.probeId !== id || expiresAt - now > 1000) throw new Error('Invalid scope proof');
    const message = { v: 1, op: 'scope-proof', probeId: id, ...session, ...owner, ...claim, expiresAt };
    const transcript = ['noi-worker-scope-v1', origin, session.clientId, session.hello, id,
      owner.profileId, owner.operationId, owner.generation, owner.ownerRevision,
      claim.nonce, claim.attemptId, claim.tabId, claim.documentId, expiresAt];
    return { message, transcript: Buffer.from(JSON.stringify(transcript)) };
  }

  const bind = exact(action, ['op']) && action.op === 'owner-bind';
  const normal = exact(action, ['op', 'requestId']) &&
    ['initial-proxy', 'proxy-status', 'proxy-route'].includes(action.op) && uuid(action.requestId);
  const navigation = exact(action, ['op', 'requestId', 'revision']) &&
    action.op === 'navigation-fenced' && uuid(action.requestId) && hex(action.revision, 64);
  if ((!bind && !normal && !navigation) || expiresAt - now > 5000) throw new Error('Invalid worker command');
  const common = { v: 1, op: action.op, commandId: id, nonce: claim.nonce,
    attemptId: claim.attemptId, tabId: claim.tabId, documentId: claim.documentId, expiresAt };
  const tail = bind ? [owner.profileId, owner.operationId, owner.generation, owner.ownerRevision,
    claim.nonce, claim.attemptId, claim.tabId, claim.documentId, expiresAt] :
    [owner.profileId, owner.operationId, owner.generation, owner.ownerRevision, action.requestId, claim.nonce, claim.attemptId, claim.tabId, claim.documentId, expiresAt,
      ...(navigation ? [action.revision] : [])];
  const message = bind ? { ...common, ...owner } :
    { ...common, ...owner, requestId: action.requestId, ...(navigation ? { revision: action.revision } : {}) };
  const transcript = ['noi-worker-command-v1', origin, session.clientId, session.hello, action.op, id, ...tail];
  return { message, transcript: Buffer.from(JSON.stringify(transcript)) };
}
