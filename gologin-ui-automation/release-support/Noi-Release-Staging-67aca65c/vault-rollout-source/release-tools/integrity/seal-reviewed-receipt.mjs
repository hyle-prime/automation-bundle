import { createPublicKey } from 'node:crypto';
import { pinPayloadToSign,formatPinReceipt,verifyPinReceipt } from './pin-receipt.mjs';

const fileKeys=['browser','app','helper','asar'];
const validDigest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const exact=(object,keys)=>object && Object.getPrototypeOf(object)===Object.prototype &&
    Object.keys(object).length===keys.length && keys.every(k=>Object.hasOwn(object,k));
const decline=()=>{throw Error('Review or offline release signature refused.');};
/** Detached receipt only. The caller must be an authorized offline release
 * operator, not renderer/installer/app IPC. This module never loads or writes
 * a private key, applies settings, reads the Windows app or registers a host.
 * Supply a separately verified, fixed deployment review of the final bytes.
 * An independently controlled signer returns raw P-256/IEEE-P1363 bytes.
 */
export async function sealReviewedRelease({compiled,review,signOffline}) {
  if(!exact(review,['artifacts','electronPeIntegrity','windowsDependencyRootsProtected','expectedFinalBuild']) ||
      review.electronPeIntegrity!==true || review.windowsDependencyRootsProtected!==true ||
      review.expectedFinalBuild!==compiled?.releaseId || !exact(review.artifacts,fileKeys) || typeof signOffline!=='function')decline();
  try {
    const releasePin=createPublicKey({key:Buffer.from(compiled.spki,'base64url'),format:'der',type:'spki'});
    if(releasePin.asymmetricKeyType!=='ec' || releasePin.asymmetricKeyDetails?.namedCurve!=='prime256v1' ||
        releasePin.export({type:'spki',format:'der'}).toString('base64url')!==compiled.spki ||
        compiled.spki===compiled.installationSpki)decline();
    const data={v:2,releaseId:compiled.releaseId,extensionId:compiled.extensionId};
    for(const k of fileKeys){
      const entry=review.artifacts[k], pathKey=k+'Path', hashKey=k+'Sha256';
      if(!exact(entry,['path','sha256']) || entry.path!==compiled.fixedPaths?.[pathKey] || !validDigest(entry.sha256))decline();
      data[pathKey]=entry.path;data[hashKey]=entry.sha256;
    }
    if(data.helperSha256!==compiled.installedHelperSha256)decline();
    const {body,transcript}=pinPayloadToSign(data);
    const signature=await signOffline(Buffer.from(transcript));
    const receipt=formatPinReceipt(body,signature);
    verifyPinReceipt(receipt,compiled);
    return receipt;
  } catch {decline();}
}
