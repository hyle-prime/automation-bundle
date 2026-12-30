import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const oldSha="10a9723c89b0daf27af6efa6c6890eb6111c147972f747e3e25df826a5f79968";
const newSha="f9debff0556c046121847f2de8311cbf70dc999ed2b8d0a5da19abb4fb8a6622";
const anchor='  const noiNative = startNoiNativeCandidate(process.resourcesPath, {\n';
const old=anchor+'    userData:app.getPath("userData"),\n'+'    decrypt:bytes=>{';
const replacement=anchor+'    decrypt:bytes=>{';
const hash=x=>createHash('sha256').update(x).digest('hex');
export function preview(input){
  const sha=hash(input), text=input.toString('utf8');
  if(!Buffer.from(text).equals(input) || input.length>256000)throw Error('Unsupported IPC source.');
  if(sha===newSha)return {mode:'already-exact',bytes:input};
  if(sha!==oldSha || text.split(old).length!==2 ||
     text.split('void noiBridge.restore();').length!==2 ||
     text.split('noiNative.stop();').length!==2 ||
     text.split('}, claim => noiBridge.admitNative(claim), app.isPackaged);').length!==2)
    throw Error('Reviewed earlier Windows merge hash/anchor mismatch; preserve source and review individually.');
  const bytes=Buffer.from(text.replace(old,replacement));
  if(hash(bytes)!==newSha)throw Error('Unexpected merged digest.');
  return {mode:'remove-obsolete-userData-field-only',bytes};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [path,mode,...extra]=process.argv.slice(2);
    if(!path || extra.length || (mode!==undefined && mode!=='--emit'))throw Error('Usage: node merge-ipc.mjs <exact scratch ipc.ts> [--emit]');
    const {mode:result,bytes}=preview(readFileSync(path));
    if(mode==='--emit')process.stdout.write(bytes);
    else console.log(JSON.stringify({mode:result,resultSha256:hash(bytes),wroteFiles:false}));
  }catch(e){console.error(e.message);process.exitCode=1;}
}
