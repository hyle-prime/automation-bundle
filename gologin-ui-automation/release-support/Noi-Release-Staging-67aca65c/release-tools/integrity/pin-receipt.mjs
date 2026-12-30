import { createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { win32 } from "node:path";

export const domain = Buffer.from("noi-native-install-pins-v2\0","ascii");
const keys=["v","releaseId","extensionId","browserPath","browserSha256",
  "appPath","appSha256","helperPath","helperSha256","asarPath","asarSha256"];
const pathKeys=["browserPath","appPath","helperPath","asarPath"];
const hashKeys=["browserSha256","appSha256","helperSha256","asarSha256"];
const max=16_384;
const fail=()=>{throw new Error("Nối release pins were not verified.");};
const asciiToken=(text)=>typeof text === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(text);
const exact=(object,names)=>object && Object.getPrototypeOf(object)===Object.prototype
  && Reflect.ownKeys(object).length===names.length && names.every(k=>Object.hasOwn(object,k));
const digest=(text)=>typeof text==="string" && /^[0-9a-f]{64}$/.test(text);
const same=(a,b)=>a.length===b.length && timingSafeEqual(a,b);
const samePath=(a,b)=>a.toLowerCase()===b.toLowerCase();
function checkedWindowsPath(file){
  if(typeof file!=="string" || file.length>480 || !/^[A-Za-z]:\\[^\\]/.test(file)
     || file.includes("/") || file!==win32.normalize(file)) fail();
  const parts=file.slice(3).split("\\");
  if(parts.some(p=>!/^[A-Za-z0-9_.() -]{1,128}$/.test(p) || /^ |[. ]$/.test(p) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(p))) fail();
  return file;
}
function record(value){
  if(!exact(value,keys) || value.v!==2 || !asciiToken(value.releaseId) ||
     typeof value.extensionId!=="string" || !/^[a-p]{32}$/.test(value.extensionId)) fail();
  for(const k of pathKeys) checkedWindowsPath(value[k]);
  for(const k of hashKeys) if(!digest(value[k])) fail();
  if(new Set(pathKeys.map(k=>value[k].toLowerCase())).size!==pathKeys.length) fail();
  return Object.fromEntries(keys.map(k=>[k,value[k]]));
}
function fromBase64url(value,upper){
  if(typeof value!=="string" || value.length>upper || !/^[A-Za-z0-9_-]+$/.test(value)) fail();
  const bytes=Buffer.from(value,"base64url");
  if(bytes.toString("base64url")!==value)fail();
  return bytes;
}
/** Canonical ABI for offline signing. Signature uses P-256 SHA-256 IEEE P1363. */
export function pinPayloadToSign(value){
  const body=Buffer.from(JSON.stringify(record(value)),"utf8");
  return {body,transcript:Buffer.concat([domain,body])};
}
export function formatPinReceipt(body,signature){
  if(!Buffer.isBuffer(body) || body.length>=max || !Buffer.isBuffer(signature) || signature.length!==64)fail();
  return Buffer.from(JSON.stringify({v:2,body:body.toString("base64url"),signature:signature.toString("hex")}),"utf8");
}
/** verify before any file lookup; trust comes only from compile-time pins. */
export function verifyPinReceipt(receipt,{spki,releaseId,extensionId,fixedPaths,installedHelperSha256}){
  try{
    if(!Buffer.isBuffer(receipt) || receipt.length<1 || receipt.length>max || !digest(installedHelperSha256)
       || !exact(fixedPaths,pathKeys)) fail();
    const envelope=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(receipt));
    if(!exact(envelope,["v","body","signature"]) || envelope.v!==2 ||
       typeof envelope.signature!=="string" || !/^[0-9a-f]{128}$/.test(envelope.signature)) fail();
    const body=fromBase64url(envelope.body,max);
    const receiptSignature=Buffer.from(envelope.signature,"hex");
    // Byte exact envelope and canonical UTF-8 payload: duplicate keys,
    // alternative encodings and surplus whitespace are not accepted.
    if(!same(formatPinReceipt(body,receiptSignature),receipt))fail();
    const der=fromBase64url(spki,160);
    const key=createPublicKey({key:der,format:"der",type:"spki"});
    if(key.asymmetricKeyType!=="ec" || key.asymmetricKeyDetails?.namedCurve!=="prime256v1"
        || !same(key.export({format:"der",type:"spki"}),der) ||
        !verify("sha256",Buffer.concat([domain,body]),{key,dsaEncoding:"ieee-p1363"},receiptSignature)) fail();
    const parsed=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(body));
    const canonical=pinPayloadToSign(parsed);
    if(!same(canonical.body,body) || parsed.releaseId!==releaseId || parsed.extensionId!==extensionId ||
       !same(Buffer.from(parsed.helperSha256,"hex"),Buffer.from(installedHelperSha256,"hex")))fail();
    for(const k of pathKeys) if(!samePath(parsed[k],checkedWindowsPath(fixedPaths[k]))) fail();
    return Object.freeze(record(parsed));
  }catch{fail();}
}
/**
 * Portable policy only. Production inspectFile must open without following
 * links/reparse points, check canonical volume/path and protected parent ACLs,
 * and hash the held regular file. No path/hashes are trusted from IPC/env.
 */
export async function verifyInstalledRelease({receipt,trust,processExecPath,inspectFile}){
  try{
    const pins=verifyPinReceipt(receipt,trust);
    if(!samePath(pins.appPath,checkedWindowsPath(processExecPath)))fail();
    for(let i=0;i<pathKeys.length;i++){
      const path=pins[pathKeys[i]];
      const inspected=await inspectFile(path);
      if(!inspected || inspected.protected!==true || inspected.regular!==true ||
         !samePath(path,checkedWindowsPath(inspected.canonicalPath)) || !digest(inspected.sha256) ||
         !same(Buffer.from(inspected.sha256,"hex"),Buffer.from(pins[hashKeys[i]],"hex")))fail();
    }
    return pins;
  }catch{fail();}
}
