import { createPublicKey } from 'node:crypto';
import { win32 } from 'node:path';
import { pinPayloadToSign } from '../../release-tools/integrity/pin-receipt.mjs';

const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const productionVault="C:\\Users\\HuyHaySuy\\AppData\\Local\\NoiIdentityVault-01";
const productionId="elnmieemjggoaagamjielppdhnobgcob";
const requiredPaths = ['browserPath', 'appPath', 'helperPath', 'asarPath'];
const reject = () => { throw new Error('Reviewed activation build input or evidence refused.'); };
const testPublic = value => {
  try {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{122}$/.test(value)) return false;
    const bytes = Buffer.from(value, 'base64url');
    const pin = createPublicKey({key: bytes, type:'spki', format:'der'});
    return pin.asymmetricKeyType === 'ec' && pin.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
      pin.export({type:'spki', format:'der'}).toString('base64url') === value;
  } catch { return false; }
};

/** Validate supplied public records and exact final path relationships before reading binaries.
 * Not a substitute for reviewing compiled semantics or the physical deployment. */
export function checkedActivationSpec(spec, inventory) {
  if (!exact(spec, ['v','kind','trust','browserSha256','compiledMainReview']) || spec.v !== 1 ||
      spec.kind !== 'reviewed-noi-native-staging-input' || !hex64(spec.browserSha256) ||
      !exact(spec.trust, ['spki','releaseId','extensionId','fixedPaths','installedHelperSha256',
        'installationSpki','systemPowerShellSha256','vaultRoot']) || !exact(spec.trust.fixedPaths, requiredPaths)) reject();
  const trust = spec.trust;
  const vault=trust.vaultRoot;
  if(typeof vault!=='string' || !/^[A-Za-z]:\\[^\\]/.test(vault) || win32.normalize(vault)!==vault ||
     !/\\AppData\\Local\\NoiIdentityVault-\d{2}$/i.test(vault) ||
     vault.slice(3).split('\\').some(x=>!/^[-A-Za-z0-9_.() ]{1,100}$/.test(x) || /^ |[. ]$/.test(x) ||
       /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(x)) ||
     (trust.extensionId===productionId && vault!==productionVault))reject();
  if (!testPublic(trust.spki) || !testPublic(trust.installationSpki) || trust.spki === trust.installationSpki ||
      !hex64(trust.installedHelperSha256) || !hex64(trust.systemPowerShellSha256) ||
      !Array.isArray(spec.compiledMainReview) || spec.compiledMainReview.length < 1 || spec.compiledMainReview.length > 16) reject();
  // Validate the release ABI and block all noncanonical/UNC/NT paths without guessing a physical source location.
  pinPayloadToSign(makePayload(trust, {browserSha256:spec.browserSha256, executableSha256:'0'.repeat(64),
    asarSha256:'0'.repeat(64), helperSha256:trust.installedHelperSha256}));
  const {browserPath, appPath, helperPath, asarPath} = trust.fixedPaths;
  const resources = win32.join(win32.dirname(appPath), 'resources');
  if (win32.basename(appPath) !== 'gologin-ui-automation.exe' ||
      !/\\\.gologin\\browser\\orbita-browser-156\\chrome\.exe$/i.test(browserPath) ||
      helperPath !== win32.join(resources, 'noi-native', 'NoiNativeHost.exe') ||
      asarPath !== win32.join(resources, 'app.asar')) reject();
  const seen = new Set();
  for (const row of spec.compiledMainReview) {
    if (!exact(row, ['path','sha256']) || typeof row.path !== 'string' ||
        !/^out\/main\/[a-zA-Z0-9_@+./ -]+\.(?:c?js|mjs)$/.test(row.path) ||
        !hex64(row.sha256) || !Object.hasOwn(inventory, row.path) || inventory[row.path] !== row.sha256 ||
        seen.has(row.path)) reject();
    seen.add(row.path);
  }
  return spec;
}

export function makePayload(trust, bytes) {
  if (bytes.helperSha256 !== trust.installedHelperSha256) reject();
  const {browserPath,appPath,helperPath,asarPath} = trust.fixedPaths;
  return {v:2,releaseId:trust.releaseId,extensionId:trust.extensionId,
    browserPath,browserSha256:bytes.browserSha256,appPath,appSha256:bytes.executableSha256,
    helperPath,helperSha256:bytes.helperSha256,asarPath,asarSha256:bytes.asarSha256};
}

/** Sanity check that the published public strings are present in the reviewed
 * compiled bytes. Presence is not proof that the program enforces them. */
export function checkPinAnchors(trust, mainPieces, helper) {
  const pinPaths = Object.values(trust.fixedPaths);
  for (const text of [trust.spki, trust.installationSpki, trust.releaseId, trust.extensionId,
    trust.installedHelperSha256, trust.systemPowerShellSha256, trust.vaultRoot, ...pinPaths]) {
    if (!mainPieces.some(piece => piece.includes(text) || piece.includes(JSON.stringify(text).slice(1, -1)))) reject();
  }
  for (const text of [trust.spki, trust.releaseId, `chrome-extension://${trust.extensionId}`, ...pinPaths]) {
    if (!helper.includes(Buffer.from(text, 'utf16le'))) reject();
  }
}

export function deferredReceiptDraft(spec, bytes) {
  if (bytes.browserSha256 !== spec.browserSha256) reject();
  const payload = makePayload(spec.trust, bytes);
  const {body} = pinPayloadToSign(payload);
  return {v:1, kind:'UNSIGNED-REVIEW-DRAFT-DO-NOT-DEPLOY',
    expectedReceiptPath:win32.join(win32.dirname(payload.helperPath), 'noi-native-pins.json'),
    candidate:JSON.parse(body.toString('utf8')),
    physicalPathsVerified:false, authenticodeVerified:false, signatureCreated:false,
    modifiedAfterHashRequiresReverification:true};
}
