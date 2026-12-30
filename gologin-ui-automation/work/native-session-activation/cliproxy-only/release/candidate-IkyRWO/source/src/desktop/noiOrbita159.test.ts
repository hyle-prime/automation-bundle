import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, generateKeyPairSync, sign } from "node:crypto";
import { win32 } from "node:path";
import { PACKAGED_RELEASE_TRUST as original } from "./noiCompiledReleaseTrust.js";
import { formatPinReceipt, pinPayloadToSign } from "./noiPinReceipt.mjs";
import { verifyNoiReleaseEntry } from "./noiReleaseGate.mjs";
import { createNoiNativeSessionLifetime, type NativeProcessObservation } from "./noiNativeSessionLifetime.js";
import { orbitaOptionLabel } from "../gologin/profilePolicyControls.js";

const primary = original.fixedPaths.browserPath;
const secondary = primary.replace("orbita-browser-156", "orbita-browser-159");
const expectedHash = "97ae4ea8201d4b0fd8a383ce31356ed1a7edd61eb6cf5f6f473cf5dc59765ca0";
const digest = () => randomBytes(32).toString("hex");

async function fixture(mode: string) {
  const {publicKey, privateKey} = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const trust = {...original, spki: publicKey.export({format:"der",type:"spki"}).toString("base64url")};
  const {fixedPaths,releaseId,extensionId} = trust;
  const data = {v:2,releaseId,extensionId,...fixedPaths,browserSha256:digest(),helperSha256:trust.installedHelperSha256,
    appSha256:digest(),asarSha256:digest()};
  const {body,transcript} = pinPayloadToSign(data);
  const signature = sign("sha256",transcript,{key:privateKey,dsaEncoding:"ieee-p1363"});
  if(mode === "bad signature") signature[0] ^= 1;
  const receipt = formatPinReceipt(body,signature);
  const paths: string[] = [];
  const release = await verifyNoiReleaseEntry({
    trust,resourcesPath:win32.dirname(fixedPaths.asarPath),packaged:true,expectedExtensionId:extensionId,
    platform:"win32",execPath:fixedPaths.appPath,
    inspect:async (files:string[],readReceipt:boolean) => files.map(canonicalPath => {
      paths.push(canonicalPath);
      const file = {canonicalPath,protected:true,regular:true};
      if(readReceipt) return {...file,bytes:receipt.toString("base64")};
      if(canonicalPath === secondary) {
        if(mode === "missing") throw Error("ENOENT");
        return {...file,canonicalPath:mode==="redirected"?secondary.replace("-159","-158"):secondary,
          sha256:mode==="wrong digest"?data.browserSha256:mode==="previous build"?"cc17c1e5ebe6acfd51cb6d75c0ad556e12b4d5d02e9ef351ce88ccf078687f77":expectedHash,protected:mode!=="unprotected",regular:mode!=="link"};
      }
      if(canonicalPath===primary && mode==="bad primary") return {...file,sha256:expectedHash};
      const key = Object.entries(fixedPaths).find(([,v])=>v===canonicalPath)?.[0];
      assert.ok(key);
      return {...file,sha256:data[key.replace("Path","Sha256") as keyof typeof data]};
    })
  });
  return {release,paths};
}

test("Orbita major labels preserve both user choices and the unspecified default",()=>{
  assert.equal(orbitaOptionLabel("159"),"Chrome 159");
  assert.equal(orbitaOptionLabel("156"),"Chrome 156");
  assert.equal(orbitaOptionLabel(undefined),undefined);
});

test("verified release admits both exact installed images",async()=>{
  const {release}=await fixture("ok");
  assert.deepEqual(release?.browserImages,[primary,secondary]);
  assert.ok(Object.isFrozen(release?.browserImages));
});
for(const mode of ["bad signature","bad primary"]) test("invalid signed base blocks secondary: "+mode,async()=>{
  const {release,paths}=await fixture(mode);
  assert.equal(release,null);
  assert.equal(paths.includes(secondary),false);
});
for(const mode of ["missing","wrong digest","previous build","redirected","unprotected","link"]) test("keep 156 and deny 159: "+mode,async()=>{
  const {release,paths}=await fixture(mode);
  assert.deepEqual(release?.browserImages,[primary]);
  assert.equal(paths.filter(p=>p===secondary).length,1);
});

test("concurrent 156 and 159 admissions retain distinct lifetimes and reject another image",async t=>{
  const {release}=await fixture("ok");
  assert.ok(release);
  const rows = new Map<number,NativeProcessObservation>();
  const effects:string[]=[];
  const live=new Set<string>();
  const watcher=createNoiNativeSessionLifetime({browserImage:release.browserImages,
    inspect:async pids=>new Map(pids.map(pid=>[pid,rows.get(pid)!])),
    isCurrent:c=>live.has(c.clientId),release:c=>{effects.push(c.clientId);return live.delete(c.clientId);}
  });
  t.after(watcher.close);
  const check=async(pid:number,image:string,created="100")=>{
    const claim={origin:"chrome-extension://"+original.extensionId,clientId:String(pid).padStart(32,"0"),hello:"04"+"b".repeat(128)};
    const admission={ok:true as const,hello:"04"+"c".repeat(128),fingerprint:"d".repeat(12)};
    live.add(claim.clientId);
    rows.set(pid,{state:"present",image,created});
    return watcher.inspectAdmission(claim,admission,{pid,created:"100"},new AbortController().signal);
  };
  const [a,b]=await Promise.all([check(1,primary),check(2,secondary)]);
  assert.equal(a?.(),true);assert.equal(b?.(),true);assert.equal(b?.(),false);
  assert.equal(await check(2,primary).then(commit=>commit?.()),false);
  for(const invalid of [secondary.replace("-159","-158"),secondary+".old",secondary.replace("159","159\\..\\orbita-browser-159")])
    assert.equal(await check(3,invalid),undefined);
  assert.equal(await check(4,secondary,"101"),undefined);
  rows.set(2,{state:"absent"});await watcher.sweep();await watcher.sweep();
  assert.deepEqual(effects,["2".padStart(32,"0")]);assert.equal(watcher.trackedCount(),1);
  rows.set(1,{state:"present",image:secondary,created:"200"});await watcher.sweep();
  assert.deepEqual(effects,["2".padStart(32,"0"),"1".padStart(32,"0")]);
});
