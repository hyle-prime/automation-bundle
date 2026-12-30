import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkedActivationSpec, checkPinAnchors, deferredReceiptDraft } from "./activation-input.mjs";

const here=dirname(fileURLToPath(import.meta.url)), tools=join(here,"..","..","release-tools");
const toolRequire=createRequire(join(tools,"package.json"));
const imported=async id=>import(pathToFileURL(toolRequire.resolve(id)).href);
const {packager}=await imported("@electron/packager");
const {flipFuses,getCurrentFuseWire,FuseState,FuseVersion,FuseV1Options}=await imported("@electron/fuses");
const {getRawHeader,extractFile}=await imported("@electron/asar");
const {NtExecutable,NtExecutableResource}=await imported("resedit");
const version="42.4.0", logicalName="gologin-ui-automation", appVersion="0.2.0";
const runtimeName="electron-v42.4.0-win32-x64.zip", main="out/main/main.js";
const runtimeHash="ffc056685b4a769d7977ef3d58bdc332446d081f025ee074d77b498d2962e2cd";
const disabledHelperSha256="bd99343019cc9dc17bc476a4468616c299b96cd7965b608ba8b703168c910501";
const toolRows={
  "node_modules/@electron/packager":"sha512-CYg4fnx9GPmNzs1EV7Nnb66Ag58CVYRlIGYTE4hluMUACur7hNZ5JBDh1P59HYA27CUQfOncLlN2Dm/fDZRpbw==",
  "node_modules/@electron/fuses":"sha512-LoKJUXNiJ4JM8IIrUltSHI+8pkogaGj5wmJx81jE/Wk3g2w1/kfMbTEKNoY5kitGE8hiC12h32R/1SlywFtxXg==",
  "node_modules/electron":"sha512-OXXqh9LD9KxXPv2Fe25EfU9N9AvWTuV6V81sfhQaNvTAXCd9ONA+Q4OWvMe+CmYD6xIwjFxGGtG/ZphDYYC5OQ=="
};
const fuseConf={version:FuseVersion.V1,[FuseV1Options.RunAsNode]:false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]:false,[FuseV1Options.EnableNodeCliInspectArguments]:false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]:true,[FuseV1Options.OnlyLoadAppFromAsar]:true};
const hash=value=>createHash("sha256").update(value).digest("hex");
const shaOK=value=>typeof value==="string" && /^[0-9a-f]{64}$/.test(value);
const parseFile=async file=>JSON.parse(await readFile(file,"utf8"));
const plain=x=>x!==null && typeof x==="object" && Object.getPrototypeOf(x)===Object.prototype;
const owns=(obj,key)=>Object.hasOwn(obj,key);
async function fileHash(file) {
  const h=createHash("sha256");
  for await(const chunk of createReadStream(file))h.update(chunk);
  return h.digest("hex");
}
async function exactArtifactPath(file,isDirectory=false) {
  const same=(a,b)=>process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b;
  if(!isAbsolute(file) || !same(resolve(file),file) || !same(await realpath(file),file))throw Error("Expected a canonical absolute path.");
  const stat=await lstat(file);
  if(stat.isSymbolicLink() || (isDirectory?!stat.isDirectory():!stat.isFile()||stat.nlink!==1))throw Error("Links or non-regular input are not allowed.");
  return stat;
}
async function verifyTools() {
  const lock=await parseFile(join(tools,"package-lock.json"));
  assert.equal((await parseFile(join(tools,"node_modules","electron","package.json"))).version,version);
  for(const [name,row] of Object.entries(lock.packages)){
    if(name && (new URL(row.resolved).origin!=="https://registry.npmjs.org" ||
       !/^sha512-[a-zA-Z0-9+/]+={0,2}$/.test(row.integrity)))throw Error("Non-SRI or foreign locked dependency.");
  }
  for(const [entry,expected] of Object.entries(toolRows))assert.equal(lock.packages[entry]?.integrity,expected);
  assert.equal((await parseFile(join(tools,"node_modules","electron","checksums.json")))[runtimeName],runtimeHash);
}
function safeEntry(file) {
  const parts=file.split("/");
  return file.length<=360 && parts.length<=32 &&
    (file==="package.json" || parts.length>1 && (parts[0]==="out" || parts[0]==="node_modules")) &&
    parts.every(part=>/^[a-zA-Z0-9_@+.() -]{1,100}$/.test(part) && !/^ |[. ]$/.test(part) &&
      !/^(?:\.|\.git|\.env|\.npmrc|\.cache|\.bin|\.ssh|\.aws|settings(?:\.[a-z0-9]+)?|user[ -]?data|profiles(?:\.[a-z0-9]+)?|cookies|local state|secure preferences|noi-native-pins\.json|private\.dpapi)$/i.test(part) &&
      !/(?:\.(?:pem|pfx|p12|key|sqlite3?|db|log|bak|tmp)|^id_(?:rsa|ed25519|ecdsa)(?:\.pub)?)$/i.test(part) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}
async function fileInventory(app, expected) {
  await exactArtifactPath(app,true);
  if(!plain(expected) || !owns(expected,"package.json") || !owns(expected,main) ||
     Object.keys(expected).length>40000 || Object.entries(expected).some(([p,h])=>!safeEntry(p)||!shaOK(h)))throw Error("Invalid reviewed inventory.");
  let found=0,bytes=0;
  const names=new Set();
  async function walk(dir,prefix){
    for(const child of await readdir(dir,{withFileTypes:true})){
      const file=prefix+child.name, local=join(dir,child.name), lower=file.toLowerCase();
      if(names.has(lower))throw Error("Case-colliding path.");
      names.add(lower);
      if(child.isDirectory()){
        if(!safeEntry(file+"/__dir_probe.txt"))throw Error("Disallowed input directory.");
        await exactArtifactPath(local,true); await walk(local,file+"/"); continue;
      }
      if(!child.isFile() || !safeEntry(file) || !owns(expected,file))throw Error("File outside reviewed inventory.");
      const stat=await exactArtifactPath(local);
      bytes+=stat.size; found++;
      if(stat.size>128*1024*1024 || bytes>768*1024*1024 || await fileHash(local)!==expected[file])throw Error("Input digest or size mismatch.");
    }
  }
  await walk(app,"");
  if(found!==Object.keys(expected).length)throw Error("Missing reviewed input.");
  const pkg=await parseFile(join(app,"package.json"));
  if(pkg.name!==logicalName || pkg.version!==appVersion || pkg.main!==main || pkg.productName && pkg.productName!==logicalName)
    throw Error("App identity/version or entry point differs from reviewed target.");
  return {files:found,bytes};
}
async function readInventory(file) {
  if((await exactArtifactPath(file)).size>8*1024*1024)throw Error("Inventory exceeds size limit.");
  const input=await parseFile(file);
  if(!plain(input) || Object.keys(input).length!==3 || input.v!==1 ||
     input.kind!=="reviewed-noi-app-only" || !plain(input.files))throw Error("Expected externally reviewed app-only inventory.");
  return input.files;
}
// This is the exact reviewed manifest transformation in Packager 20.3.1;
// runtime fields are preserved and no other ASAR file may change.
function packagedManifestDigest(value) {
  const fields=["devDependencies","scripts","workspaces","packageManager","resolutions","overrides","pnpm",
    "private","publishConfig","devEngines","jest","eslintConfig","prettier","browserslist","lint-staged",
    "nano-staged","husky","commitlint","mocha","ava","nyc","c8","tap","xo","standard"];
  for(const field of fields)delete value[field];
  return hash(JSON.stringify(value,null,2)+"\n");
}
async function verifyOutput(directory,expected,expectedHelper) {
  await exactArtifactPath(directory,true);
  const exe=join(directory,logicalName+".exe"), asar=join(directory,"resources","app.asar");
  await exactArtifactPath(exe);await exactArtifactPath(asar);
  const fuses=await getCurrentFuseWire(exe);
  assert.equal(fuses.version,FuseVersion.V1);
  for(const [key,value] of Object.entries(fuseConf))if(key!=="version")assert.equal(fuses[key],value?FuseState.ENABLE:FuseState.DISABLE);
  const {header,headerString}=getRawHeader(asar), headerSha256=hash(headerString);
  const resource=NtExecutableResource.from(NtExecutable.from(await readFile(exe),{ignoreCert:true})).entries
    .filter(x=>x.type==="INTEGRITY" && x.id==="ELECTRONASAR");
  assert.equal(resource.length,1);
  const embedded=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(resource[0].bin));
  if(!Array.isArray(embedded)||embedded.length!==1||Object.keys(embedded[0]).length!==3
     || embedded[0].file.replaceAll("/","\\").toLowerCase()!=="resources\\app.asar"
     || embedded[0].alg.toLowerCase()!=="sha256"||embedded[0].value!==headerSha256)throw Error("PE/ASAR resource mismatch.");
  const observed=new Set();
  function tree(node,prefix){
    for(const [name,value] of Object.entries(node.files)){
      if(name.includes("/") || name.includes("\\") || !plain(value) || value.link!==undefined || value.unpacked)throw Error("Unsafe archive entry.");
      const path=prefix+name;
      if(value.files)tree(value,path+"/");
      else {
        if(observed.has(path) || !owns(expected,path) || hash(extractFile(asar,join(...path.split("/"))))!==expected[path])throw Error("Archive file differs from reviewed bytes.");
        observed.add(path);
      }
    }
  }
  tree(header,"");
  assert.equal(observed.size,Object.keys(expected).length);
  const resourcesDirectory=join(directory,"resources");
  const entries=(await readdir(resourcesDirectory)).sort();
  assert.deepEqual(entries,["app.asar","noi-native"]);
  const helper=join(resourcesDirectory,"noi-native","NoiNativeHost.exe");
  await exactArtifactPath(helper);
  assert.deepEqual(await readdir(dirname(helper)),["NoiNativeHost.exe"]);
  assert.equal(await fileHash(helper),expectedHelper);
  return {executableSha256:await fileHash(exe),asarSha256:await fileHash(asar),asarHeaderSha256:headerSha256,
    helperSha256:expectedHelper};
}
async function build(input,inventory,kind,activation=null){
  await verifyTools();
  const zip=join(tools,"vendor",runtimeName);
  const helper=activation?.helper ?? join(tools,"cross-csharp","NoiNativeHost.Disabled.exe");
  const expectedHelper=activation?.spec.trust.installedHelperSha256 ?? disabledHelperSha256;
  await exactArtifactPath(zip);await exactArtifactPath(helper);
  assert.equal(basename(zip),runtimeName);
  assert.equal(await fileHash(zip),runtimeHash);
  assert.equal(await fileHash(helper),expectedHelper);
  let browserSha256;
  if(activation){
    if(expectedHelper===disabledHelperSha256 || basename(helper)!=="NoiNativeHost.exe" ||
       basename(activation.browser).toLowerCase()!=="chrome.exe")throw Error("Explicit reviewed compiled helper and Orbita files required.");
    const browserStat=await exactArtifactPath(activation.browser);
    if(browserStat.size>768*1024*1024 || (await lstat(helper)).size>32*1024*1024)
      throw Error("Reviewed Windows executable exceeds limit.");
    browserSha256=await fileHash(activation.browser);
    if(browserSha256!==activation.spec.browserSha256)throw Error("Reviewed Orbita digest differs.");
    // Ensure both are parseable Windows PE files. This is deliberately not signature/ACL validation.
    NtExecutable.from(await readFile(activation.browser),{ignoreCert:true});
    NtExecutable.from(await readFile(helper),{ignoreCert:true});
  }
  const info=await fileInventory(input,inventory);
  // Exclusive scratch root, independent of production and cache/source folders.
  const root=await mkdtemp(join(here,"NoiPack-"));
  const app=join(root,"app-only"), native=join(root,"noi-native"), out=join(root,"packages"), tmp=join(root,"tmp");
  for(const dir of [app,native,out,tmp])await mkdir(dir);
  for(const file of Object.keys(inventory).sort()){
    const from=join(input,file), to=join(app,file);
    await exactArtifactPath(from);
    await mkdir(dirname(to),{recursive:true});
    await copyFile(from,to,1); // COPYFILE_EXCL
  }
  await fileInventory(app,inventory);
  const scratchHelper=join(native,"NoiNativeHost.exe");
  await copyFile(helper,scratchHelper,1);
  if(activation){
    if(await fileHash(scratchHelper)!==expectedHelper)throw Error("Helper changed while copying.");
    const mainPieces=[];
    let evidenceBytes=0;
    for(const row of activation.spec.compiledMainReview){
      const candidate=join(app,row.path);
      if((evidenceBytes+=(await lstat(candidate)).size)>64*1024*1024)throw Error("Compiled-main review files exceed limit.");
      mainPieces.push(await readFile(candidate,"utf8"));
    }
    checkPinAnchors(activation.spec.trust,mainPieces,await readFile(scratchHelper));
  }
  const dirs=await packager({dir:app,out,tmpdir:tmp,electronVersion:version,electronZipDir:dirname(zip),
    name:logicalName,executableName:logicalName,arch:"x64",platform:"win32",asar:true,
    overwrite:false,prune:false,quiet:true,ignore:()=>false,extraResource:[native]});
  if(dirs.length!==1 || !relative(out,dirs[0]) || relative(out,dirs[0]).startsWith("..") || isAbsolute(relative(out,dirs[0])))
    throw Error("Unexpected packaging output directory.");
  const dir=dirs[0];
  await flipFuses(join(dir,logicalName+".exe"),fuseConf);
  const expectedPackagedManifestSha256=packagedManifestDigest(await parseFile(join(app,"package.json")));
  const exact=await verifyOutput(dir,{...inventory,"package.json":expectedPackagedManifestSha256},expectedHelper);
  const receipt={v:1,kind,artifact:basename(dir),logicalName,appVersion,runtime:version,runtimeHash,...info,...exact,expectedPackagedManifestSha256,
    reviewedInventorySha256:hash(JSON.stringify(Object.entries(inventory).sort(([a],[b])=>a<b?-1:a>b?1:0))),
    fuses:{asarOnly:true,embeddedAsarIntegrity:true,runAsNode:false,nodeOptions:false,inspectArgs:false},
    nativeActivation:activation?"candidate-unsealed-not-provisioned":"disabled-helper",windowsLaunchVerified:false,authenticodeSigned:false,installed:false};
  await writeFile(join(root,"SCRATCH-RECEIPT.json"),JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});
  let unsignedDraft;
  if(activation){
    // Never place the draft or a signed receipt inside resources or a binary.
    // The signed artifact is created elsewhere only after final review.
    unsignedDraft=join(root,"UNSIGNED-RECEIPT-DRAFT.json");
    await writeFile(unsignedDraft,JSON.stringify(deferredReceiptDraft(activation.spec,{...exact,browserSha256}),null,2)+"\n",{flag:"wx"});
  }
  console.log(JSON.stringify({out:dir,scratchReceipt:join(root,"SCRATCH-RECEIPT.json"),unsignedDraft,...receipt},null,2));
}
async function selfTest(full){
  await verifyTools();
  assert.equal(safeEntry(main),true);
  assert.equal(safeEntry("node_modules/@runtime/helper/dist/index.js"),true);
  for(const p of [".env","out/settings.json","out/../runtime.js","out/cache.db","out/noi-native-pins.json","node_modules/.bin/test","out/NUL.txt","out/private.dpapi"])
    assert.equal(safeEntry(p),false,p);
  if(!full){ console.log("PASS: reviewed-inventory path policy and integrity-locked Electron tooling."); return; }
  const root=await mkdtemp(join(here,"Fixture-"));
  const module="node_modules/noi-mock-runtime/index.js";
  const content={"package.json":JSON.stringify({name:logicalName,version:appVersion,main,type:"commonjs",private:true}),
    [main]:"const {app}=require('electron'); require('noi-mock-runtime'); app.whenReady().then(()=>app.quit());\n",
    [module]:"module.exports = 'offline-QA';\n"};
  for(const [path,text] of Object.entries(content)){
    const local=join(root,path);await mkdir(dirname(local),{recursive:true});await writeFile(local,text,{flag:"wx"});
  }
  const expected=Object.fromEntries(Object.entries(content).map(([k,v])=>[k,hash(v)]));
  await assert.rejects(()=>fileInventory(root,{...expected,[module]:"0".repeat(64)}));
  await assert.rejects(()=>fileInventory(root,{[main]:expected[main],"package.json":expected["package.json"]}));
  await build(root,expected,"inert-mock-app-not-for-install");
}
try{
  const [cmd,input,spec,...extra]=process.argv.slice(2);
  if((cmd==="--self-test"||cmd==="--smoke") && !input && !spec)await selfTest(cmd==="--smoke");
  else if(cmd==="--build" && input && spec && !extra.length)await build(input,await readInventory(spec),"reviewed-app-candidate-not-for-install");
  else if(cmd==="--build-activation" && input && spec && extra.length===3){
    const [helper,browser,activationSpec]=extra;
    if((await exactArtifactPath(activationSpec)).size>128*1024)throw Error("Activation review exceeds size limit.");
    const inventory=await readInventory(spec);
    const checked=checkedActivationSpec(await parseFile(activationSpec),inventory);
    await build(input,inventory,"reviewed-native-activation-candidate-unsealed",{spec:checked,helper,browser});
  } else throw Error("Use --self-test, --smoke, --build <app-only> <inventory>, or --build-activation <app-only> <inventory> <helper-exe> <orbita-exe> <activation-review> (absolute paths only).");
}catch(error){console.error(error.message);process.exitCode=1;}
