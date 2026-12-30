import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const repo=path.resolve('C:/Users/HuyHaySuy/Downloads/gologin-ui-automation');
export const work=path.dirname(fileURLToPath(import.meta.url));
const old=path.join(work,'../../repair-v2/release/candidate-fkWzbp');
const trustFile='src/desktop/noiCompiledReleaseTrust.ts';
const pinDirectory='C:/Users/HuyHaySuy/Noi-Release-Staging-67aca65c/portable-e4b28bdc876f/policy/production-vault-package/pack';
export const template=path.join(work,'../../repair-v2/native/NoiNativeHost.cs');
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
    'tsconfig.json':'f5f429dcde58633951b32f87857773d96c697ce54efa5e3b4ae4642eb5f4c5c5',
    'src/desktop/noiPinReceipt.mjs':'6185445ef8cc2a46241f5f18c62d5f5eb1be4fde887f1a3ba007c3e1803667f7',
    'src/desktop/noiCompanionRuntime.mjs':'ce9175f2c7cdd7225569bb8629df07000513e3c343716a979e2c2ec1e00c4b07'
  }))assert.equal(hash(checked(path.join(base,name))),expected,'Changed build/verification input: '+name);
}
export function baseline() {
  assert.equal(process.platform,'win32');
  assert.equal(work,path.join(repo,'work/native-session-activation/repair-v4/release'));
  checked(work,true);
  assertInputs(repo);
  assert.equal(hash(checked(template)),'331b3ac579b82ff002383223755889c84fcfbe4b7edf515548cdcec8eebd5fe4');
  assert.equal(hash(checked(path.join(repo,'node_modules/electron/dist/electron.exe'))),'5cc8c0fb38d138db863e05c6279676147fde820998d8968c1203f44a9f6ee6d3');
  const file=path.join(old,'SEALED-CANDIDATE.json');
  assert.equal(hash(checked(file)),'6e383fd3e60e5b8392f2bda422217341b495a4600e08d26e54340bab66045dec');
  const v2=read(file);
  assert.equal(v2.releaseId,'prod-noi-vault-01-portable-20261222T054539Z');
  assert.equal(hash(checked(path.join(old,'activation-review.json'))),'102f2ff79f2c0164c41f5b763cd2db6b508b860b47f206151a3976958f0bb77c');
  assert.deepEqual(read(path.join(old,'activation-review.json')).trust,v2.trust);
  return v2;
}
export async function verifyPrevious() {
  const v2=baseline();
  assert.equal(hash(checked(path.join(repo,trustFile))),'78835ec32dc66214989634f95853d9a32d27e6eb19d62df14c65d0bbb87209db');
  assert.equal(hash(checked(path.join(repo,'out/main/main.js'))),'a36b88d3b9527fd4aab1ddd790a52e5ac05a0857092e701836c8a884950c89f8');
  assert.deepEqual(snapshot(path.join(repo,'out')),snapshot(path.join(old,'source/out')),'Operator differs from v2');
  const {verifyCompanionInstallation}=await import(pathToFileURL(path.join(repo,'src/desktop/noiCompanionRuntime.mjs')).href);
  assert.equal(await verifyCompanionInstallation(v2.trust),true,'v2 preflight failed');
}
export async function candidate(installed=false) {
  const v2=baseline();
  const pointer=read(latest);
  const source=pointer.runRoot;
  assert.equal(path.dirname(source),work);
  assert(/^candidate-[a-zA-Z0-9]{6}$/.test(path.basename(source)));
  checked(source,true);
  assert.equal(pointer.report,path.join(source,'SEALED-CANDIDATE.json'));
  assert.equal(hash(checked(pointer.report)),pointer.reportSha256);
  const report=read(pointer.report);
  assert.equal(report.releaseId,report.trust.releaseId);
  assert(/^prod-noi-vault-01-portable-\d{8}T\d{6}Z$/.test(report.releaseId)&&report.releaseId>v2.releaseId);
  for(const key of ['extensionId','fixedPaths','installationSpki','vaultRoot','systemPowerShellSha256'])
    assert.deepEqual(report.trust[key],v2.trust[key],key);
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
  assert.equal(hash(checked(path.join(state.transaction,'previous-noiCompiledReleaseTrust.ts'))),'78835ec32dc66214989634f95853d9a32d27e6eb19d62df14c65d0bbb87209db');
}
