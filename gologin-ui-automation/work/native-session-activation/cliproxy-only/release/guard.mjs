import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const repo=path.resolve('C:/Users/HuyHaySuy/Downloads/gologin-ui-automation');
export const work=path.dirname(fileURLToPath(import.meta.url));
const old=path.join(work,'../../orbita159-refresh/release/candidate-K4WXYe');
const trustFile='src/desktop/noiCompiledReleaseTrust.ts';
const pinDirectory='C:/Users/HuyHaySuy/Noi-Release-Staging-67aca65c/portable-e4b28bdc876f/policy/production-vault-package/pack';
export const template=path.join(work,'../../orbita159-refresh/native/NoiNativeHost.cs');
export const marker=path.join(work,'ACTIVATION-TRANSACTION.json');
export const latest=path.join(work,'LATEST-CANDIDATE.json');
const hash=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function checked(file,dir=false) {
  const stat=fs.lstatSync(file);
  assert(!stat.isSymbolicLink()&&(dir?stat.isDirectory():stat.isFile()&&stat.nlink===1),'Unexpected file type');
  assert.equal(fs.realpathSync.native(file).toLowerCase(),path.resolve(file).toLowerCase(),'Unexpected physical path');
  return file;
}
function read(file){return JSON.parse(fs.readFileSync(checked(file),'utf8'));}
export function snapshot(root) {
  const result={};
  function walk(dir,head='') {
    for(const entry of fs.readdirSync(checked(dir,true),{withFileTypes:true})) {
      const file=path.join(dir,entry.name);
      if(entry.isDirectory())walk(file,head+entry.name+'/');
      else result[head+entry.name]=hash(checked(file));
    }
  }
  walk(root);
  return result;
}
function assertInputs(base) {
  for(const [name,expected] of Object.entries({
    'scripts/build-ui-direct.ts':'f1328ff43899d4a94898d89a86467efa85243ff65e541c7e6b865ac8ffe2e216',
    'package.json':'93b6a47b3c1c31c5891977d09e0e82b9248be7a8b6ff413a61c6ab44867d99ec',
    'tsconfig.json':'29088f655666b8f3430af4ff1b8bb703067ff015f2d193ca272d50f1ecc1adb8',
    'src/desktop/noiPinReceipt.mjs':'6185445ef8cc2a46241f5f18c62d5f5eb1be4fde887f1a3ba007c3e1803667f7',
    'src/desktop/noiCompanionRuntime.mjs':'ce9175f2c7cdd7225569bb8629df07000513e3c343716a979e2c2ec1e00c4b07'
  }))assert.equal(hash(checked(path.join(base,name))),expected,'Changed build/verification input: '+name);
}
export function baseline() {
  assert.equal(process.platform,'win32');
  assert.equal(work,path.join(repo,'work/native-session-activation/cliproxy-only/release'));
  checked(work,true);
  assertInputs(repo);
  assert.equal(hash(checked('C:/Users/HuyHaySuy/.gologin/browser/orbita-browser-159/chrome.exe')),'97ae4ea8201d4b0fd8a383ce31356ed1a7edd61eb6cf5f6f473cf5dc59765ca0','Orbita 159 changed');
  assert.equal(hash(checked(template)),'cb026f3b17b8cb83fcb5666ecba8fd9105818ae6197576635042bba099d61848');
  assert.equal(hash(checked(path.join(repo,'node_modules/electron/dist/electron.exe'))),'5cc8c0fb38d138db863e05c6279676147fde820998d8968c1203f44a9f6ee6d3');
  const file=path.join(old,'SEALED-CANDIDATE.json');
  assert.equal(hash(checked(file)),'a886c5621b29210e3f50858f7f5c0208374cf7c44e918ed1e815b83d42cd79cc');
  const previous=read(file);
  assert.equal(previous.releaseId,'prod-noi-vault-01-portable-20261229T094638Z');
  assert.equal(hash(checked(path.join(old,'activation-review.json'))),'68997be15e91fa40dc5d45ce15eeed60fe143f153b5fa149c806a766e6bf2eb9');
  assert.deepEqual(read(path.join(old,'activation-review.json')).trust,previous.trust);
  return previous;
}
export async function verifyPrevious() {
  const previous=baseline();
  assert.equal(hash(checked(path.join(repo,trustFile))),'8e8b8ac44f6c4b9f7ea6748154ac65c580db1920708d791a02ce9f64650fcad1');
  assert.equal(hash(checked(path.join(repo,'out/main/main.js'))),'eb4127aab607f0423187a503de2b02a8f717c0d6d9e9fe8c4bcd98804554de8f');
  assert.deepEqual(snapshot(path.join(repo,'out')),snapshot(path.join(work,'../baseline/out')),'Operator differs from previous');
  const {verifyCompanionInstallation}=await import(pathToFileURL(path.join(repo,'src/desktop/noiCompanionRuntime.mjs')).href);
  assert.equal(await verifyCompanionInstallation(previous.trust),true,'previous preflight failed');
}
export async function candidate(installed=false) {
  const previous=baseline();
  const pointer=read(latest);
  const source=pointer.runRoot;
  assert.equal(path.dirname(source),work);
  assert(/^candidate-[a-zA-Z0-9]{6}$/.test(path.basename(source)));
  checked(source,true);
  assert.equal(pointer.report,path.join(source,'SEALED-CANDIDATE.json'));
  assert.equal(hash(checked(pointer.report)),pointer.reportSha256);
  const report=read(pointer.report);
  assert.equal(report.releaseId,report.trust.releaseId);
  assert(/^prod-noi-vault-01-portable-\d{8}T\d{6}Z$/.test(report.releaseId)&&report.releaseId>previous.releaseId);
  for(const key of ['extensionId','fixedPaths','installationSpki','vaultRoot','systemPowerShellSha256'])
    assert.deepEqual(report.trust[key],previous.trust[key],key);
  assert.equal(report.nativeSourceHash,hash(template));
  assert.equal(report.sourceUnchanged,true);
  assert.equal(report.receiptPath,path.join(source,'noi-native-pins.json'));
  assert.equal(report.sourceInventory,path.join(source,'source-inventory.json'));
  assert.equal(hash(checked(report.receiptPath)),report.receiptSha256);
  assert.equal(hash(checked(report.sourceInventory)),report.sourceInventorySha256);
  const packDir=path.dirname(path.dirname(report.candidate));
  assert.equal(path.dirname(packDir),path.resolve(pinDirectory));
  assert(/^NoiPack-[A-Za-z0-9]{6}$/.test(path.basename(packDir)));
  assert.equal(report.candidate,path.join(packDir,'packages/gologin-ui-automation-win32-x64'));
  const {verifyPinReceipt}=await import(pathToFileURL(path.join(repo,'src/desktop/noiPinReceipt.mjs')).href);
  const pins=verifyPinReceipt(fs.readFileSync(report.receiptPath),report.trust);
  for(const kind of ['app','asar','helper','browser']){
    assert.equal(report.artifacts[kind].sha256,pins[kind+'Sha256']);
    assert.equal(report.artifacts[kind].path,report.trust.fixedPaths[kind+'Path']);
  }
  assert.equal(hash(checked(path.join(source,'NoiNativeHost.exe'))),pins.helperSha256);
  const generated=checked(path.join(source,'noiCompiledReleaseTrust.ts'));
  assert.equal(hash(generated),report.generatedTrustSha256);
  const constants=fs.readFileSync(generated,'utf8');
  const compiled=JSON.parse(constants.slice(constants.indexOf('{'),constants.lastIndexOf('}')+1));
  assert.deepEqual(compiled,report.trust,'Generated trust differs from candidate');
  const expected=read(report.sourceInventory);
  assertInputs(path.join(source,'source'));
  assert.deepEqual(snapshot(path.join(source,'source/src')),{...expected,'desktop/noiCompiledReleaseTrust.ts':hash(generated)},'Candidate source changed');
  if(installed)expected['desktop/noiCompiledReleaseTrust.ts']=hash(generated);
  assert.deepEqual(snapshot(path.join(repo,'src')),expected,'Source changed since build');
  assert.deepEqual(snapshot(path.join(source,'source/out')),report.operatorInventory,'Operator output changed');
  if(installed)assert.deepEqual(snapshot(path.join(repo,'out')),report.operatorInventory,'Installed Operator changed');
  else {
    await verifyPrevious();
    assert.deepEqual(snapshot(report.candidate),report.packagedInventory,'Staged package changed');
  }
  return {source,report,reportHash:pointer.reportSha256};
}
export function verifyTransaction(state,metadata) {
  assert.equal(state.reportHash,metadata.reportHash);
  assert.equal(state.releaseId,metadata.report.releaseId);
  const base=path.resolve('C:/Users/HuyHaySuy/Noi-Release-Staging-67aca65c');
  assert.equal(path.dirname(state.transaction),base);
  assert(/^activation-session-[a-zA-Z0-9]{6}$/.test(path.basename(state.transaction)));
  checked(state.transaction,true);
  assert.equal(state.previousInstalled,path.join(state.transaction,'previous-installed'));
  assert.equal(state.previousOut,path.join(state.transaction,'previous-operator-out'));
  assert.equal(state.replacement,path.join(state.transaction,'replacement'));
  assert.equal(hash(checked(path.join(state.transaction,'previous-noiCompiledReleaseTrust.ts'))),'8e8b8ac44f6c4b9f7ea6748154ac65c580db1920708d791a02ce9f64650fcad1');
}
