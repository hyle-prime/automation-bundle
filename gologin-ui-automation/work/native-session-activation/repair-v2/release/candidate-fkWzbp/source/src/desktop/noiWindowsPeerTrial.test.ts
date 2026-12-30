import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {win32} from "node:path";
import {comparePeerObservations,inspectWindowsNativePeer} from "./noiWindowsPeerTrial.js";
const root=String.raw`C:\trial\profiles\aaaaaaaaaaaaaaaaaaaaaaaa`;
const image=String.raw`C:\trial\browser\chrome.exe`;
const row=(pid:number,parent:number,created:string,command:string)=>({pid,parent,created,image,command});
const child=row(20,10,"130",'chrome.exe --type=utility');
const main=row(10,3,"100",`chrome.exe --user-data-dir="${root}"`);
const peer={pid:20,created:"130"};
test("matches live peer ancestry and exact profile directory",()=>{
 assert.equal(comparePeerObservations(peer,root,image,[child,main],[child,main]).state,"OBSERVED");
});
test("rejects another profile, image, recycled peer and changed parent",()=>{
 assert.equal(comparePeerObservations(peer,root+"b",image,[child,main],[child,main]).state,"UNCONFIRMED");
 assert.equal(comparePeerObservations(peer,root,image,[child,main],[child,{...main,image:image+"x"}]).state,"UNCONFIRMED");
 assert.equal(comparePeerObservations(peer,root,image,[child,main],[{...child,created:"131"},main]).state,"UNCONFIRMED");
 assert.equal(comparePeerObservations(peer,root,image,[child,main],[{...child,parent:11},main]).state,"UNCONFIRMED");
});
test("rejects ambiguous directory, later-created parent and incomplete lineage",()=>{
 const duplicate={...main,command:`${main.command} --user-data-dir="${root}"`};
 assert.equal(comparePeerObservations(peer,root,image,[child,duplicate],[child,duplicate]).state,"UNCONFIRMED");
 const newer={...main,created:"140"};
 assert.equal(comparePeerObservations(peer,root,image,[child,newer],[child,newer]).state,"UNCONFIRMED");
 assert.equal(comparePeerObservations(peer,root,image,[child],[child]).state,"UNCONFIRMED");
});
test("positional arguments after -- cannot establish browser directory ownership",()=>{
 const ignored={...main,command:'chrome.exe -- --user-data-dir="'+root+'"'};
 assert.equal(comparePeerObservations(peer,root,image,[child,ignored],[child,ignored]).state,"UNCONFIRMED");
});
test("pre-aborted observation fails closed without querying Windows",async()=>{
 const controller=new AbortController();controller.abort();
 const observed=await inspectWindowsNativePeer(peer,root,image,controller.signal);
 assert.equal(observed.state,"UNCONFIRMED");
});
test("reads only a self-created local process without touching GoLogin",{skip:process.platform!=="win32",timeout:20000},async()=>{
 const fakeDir=win32.join(process.cwd(),"trial-profile-aaaaaaaaaaaaaaaaaaaaaaaa");
 // A literal -- terminates Chromium switch parsing. Give Node a positional script argument instead.
 const p=spawn(process.execPath,["-e","setInterval(()=>{},1000)","local-trial",`--user-data-dir=${fakeDir}`],{stdio:"ignore",windowsHide:true});
 try {
  assert.ok(p.pid);
  const shell=win32.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const script=`([Diagnostics.Process]::GetProcessById(${p.pid})).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`;
  const created=execFileSync(shell,["-NoProfile","-NonInteractive","-Command",script],{encoding:"utf8",windowsHide:true}).trim();
  const result=await inspectWindowsNativePeer({pid:p.pid,created},fakeDir,process.execPath,new AbortController().signal);
  assert.equal(result.state,"OBSERVED");
  const mismatch=await inspectWindowsNativePeer({pid:p.pid,created},fakeDir+"x",process.execPath,new AbortController().signal);
  assert.equal(mismatch.state,"UNCONFIRMED");
 } finally {p.kill();}
});
