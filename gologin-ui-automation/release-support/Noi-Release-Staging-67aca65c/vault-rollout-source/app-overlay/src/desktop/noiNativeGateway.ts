import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { dirname } from "node:path";
import type { Readable, Writable } from "node:stream";
import { prepareNoiInstalledRelease } from "./noiReleaseGate.mjs";
import { PACKAGED_RELEASE_TRUST as compiledNoiNativeTrust } from "./noiCompiledReleaseTrust.js";

const fixedOrigin = "chrome-extension://elnmieemjggoaagamjielppdhnobgcob";
const maxFrame = 1300;
const isHex = (value:unknown, count:number): value is string =>
  typeof value === "string" && value.length === count && /^[a-f0-9]+$/.test(value);
const plain = (data:unknown): data is Record<string,unknown> =>
  !!data && typeof data === "object" && Object.getPrototypeOf(data) === Object.prototype;
const exact = (data:Record<string,unknown>, keys:string[]) =>
  Object.keys(data).length === keys.length && keys.every(k => Object.hasOwn(data,k));

export type NativeClaim = {origin:string;clientId:string;hello:string};
type Admission = {ok:true;hello:string;fingerprint:string} | {ok:false;error:string};
type SignedAdmission = {ok:true;hello:string;fingerprint:string;installationProof:string} | {ok:false;error:string};
type IdentityStore = {decrypt(ciphertext:Buffer):string};
const base64url = (s:string) => /^[A-Za-z0-9_-]+$/.test(s);
export function sealNativeAdmission(key:KeyObject,claim:NativeClaim,admission:Admission):SignedAdmission{
  if(!admission.ok)return admission;
  if(key.type!=="private" || key.asymmetricKeyType!=="ec" ||
     key.asymmetricKeyDetails?.namedCurve!=="prime256v1" || claim.origin!==fixedOrigin ||
     !isHex(claim.clientId,32) || !isHex(claim.hello,130) ||
     !isHex(admission.hello,130) || !isHex(admission.fingerprint,12))return {ok:false,error:"UNAVAILABLE"};
  const transcript=JSON.stringify(["noi-native-install-v1",claim.origin,claim.clientId,
    claim.hello,admission.hello,admission.fingerprint]);
  const installationProof=sign("sha256",Buffer.from(transcript,"utf8"),{key,dsaEncoding:"ieee-p1363"}).toString("hex");
  return {...admission,installationProof};
}
const rejection = {ok:false,error:"UNAVAILABLE"};

export function nativeFrame(data:unknown) {
  const payload=Buffer.from(JSON.stringify(data),"utf8");
  if(!payload.length || payload.length>maxFrame) throw new Error("invalid native frame");
  const header=Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header,payload]);
}

/**
 * Only call with stdio from the process this app itself spawned after verifying
 * the installed native broker. Not a localhost/listener or renderer interface.
 */
export function acceptOwnedNativeBroker(
  from:Readonly<Pick<Readable,"on">>, to:Readonly<Pick<Writable,"on"|"write">>,
  admit:(claim:NativeClaim)=>Admission|SignedAdmission, onProtocolError:()=>void
) {
  let box=Buffer.alloc(0), alive=true;
  const seen=new Set<string>();
  const stop=()=>{alive=false;box=Buffer.alloc(0);seen.clear();};
  const fail=()=>{if(!alive)return; stop(); onProtocolError();};
  to.on("error",fail); from.on("error",fail);
  from.on("end",()=>{if(box.length)fail();else stop();});
  from.on("data",(chunk:Buffer)=>{
    if(!alive)return;
    // At most a couple of records can be buffered; helper requests are one-shot
    // and the native broker serializes its round trips to this private process.
    if(!Buffer.isBuffer(chunk) || chunk.length+box.length>3*(maxFrame+4)) {fail();return;}
    box=Buffer.concat([box,chunk]);
    try {
      while(alive && box.length>=4){
        const count=box.readUInt32LE(0);
        if(count===0 || count>maxFrame){fail();return;}
        if(box.length<count+4)return;
        const message:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(box.subarray(4,count+4)));
        box=box.subarray(count+4);
        if(!plain(message) || !exact(message,["v","op","requestId","origin","clientId","hello"]) ||
           message.v!==1 || message.op!=="verified-native" || !isHex(message.requestId,32)){
          fail();return;
        }
        if(seen.has(message.requestId)) {
          to.write(nativeFrame({requestId:message.requestId,response:{ok:false,error:"REPLAY"}}));
          continue;
        }
        // Maintain a finite lifetime cache. Once full, fail closed until the
        // app is deliberately restarted; never evict an id to allow a replay.
        if(seen.size>=4096){
          to.write(nativeFrame({requestId:message.requestId,response:{ok:false,error:"LIMIT"}}));
          continue;
        }
        seen.add(message.requestId);
        let response:Admission|SignedAdmission|typeof rejection=rejection;
        if(message.origin===fixedOrigin && isHex(message.clientId,32) &&
           isHex(message.hello,130) && message.hello.startsWith("04")){
          response=admit({origin:fixedOrigin,clientId:message.clientId,hello:message.hello});
        }
        to.write(nativeFrame({requestId:message.requestId,response}));
      }
    } catch {fail();}
  });
  return stop;
}

function loadInstallationKey(store:IdentityStore,spki:string,cipher:Buffer) {
  try {
    if(spki.length>300 || !base64url(spki) || cipher.length<1 || cipher.length>4096)return undefined;
    let decoded:Buffer|undefined;
    try {
      const clear=store.decrypt(cipher);
      if(typeof clear!=="string" || clear.length>512 || !base64url(clear))return undefined;
      decoded=Buffer.from(clear,"base64url");
      if(decoded.toString("base64url")!==clear)return undefined;
      const key=createPrivateKey({key:decoded,type:"pkcs8",format:"der"});
      if(key.asymmetricKeyType!=="ec" || key.asymmetricKeyDetails?.namedCurve!=="prime256v1" ||
         createPublicKey(key).export({format:"der",type:"spki"}).toString("base64url")!==spki)return undefined;
      return key;
    } finally {decoded?.fill(0);}
  } catch {return undefined;}
  finally {cipher.fill(0);}
}

export function startNoiNativeCandidate(resourcesPath:string,identity:IdentityStore,admit:(claim:NativeClaim)=>Admission, packaged:boolean){
  let child:ReturnType<typeof spawn>|undefined, stopReader:(()=>void)|undefined, stopped=false;
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    stopReader?.();
    child?.stdin?.destroy();
    if(child && child.exitCode===null && child.signalCode===null)child.kill();
  };
  void (async()=>{
    if(stopped || !compiledNoiNativeTrust)return;
    const release=await prepareNoiInstalledRelease({
      trust:compiledNoiNativeTrust, resourcesPath, packaged,
      expectedExtensionId:fixedOrigin.slice("chrome-extension://".length)
    });
    if(!release)return;
    if(stopped){release.cipher.fill(0);return;}
    const key=loadInstallationKey(identity,release.installationSpki,release.cipher);
    if(!key || stopped)return;
    const file=release.helperPath;
    // Separate, invisible broker child; normal Orbita starts only the one-shot
    // host. Existing profile/job ownership remains with this app.
    const systemRoot=release.systemRoot;
    child=spawn(file,["--broker"],{
      shell:false,windowsHide:true,cwd:dirname(file),
      env:{SystemRoot:systemRoot,windir:systemRoot},
      stdio:["pipe","pipe","ignore"]
    });
    child.once("error",stop);
    child.once("exit",stop);
    if(!child.stdout || !child.stdin){stop();return;}
    stopReader=acceptOwnedNativeBroker(child.stdout,child.stdin,claim=>sealNativeAdmission(key,claim,admit(claim)),stop);
  })().catch(stop);
  return {stop};
}
