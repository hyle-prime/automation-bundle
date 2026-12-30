import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {OutlookPool,parseOutlookPool,OutlookError,mailboxReadProgress} from './core/studentOutlook.js';
import {StudentVerificationService,type StudentBrowser} from './core/studentVerificationService.js';
import {serializeStudentRecords} from './core/studentVerificationData.js';
const clientId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const email='student@outlook.com',other='other@outlook.com';
const verificationId='aaaaaaaaaaaaaaaaaaaaaaaa',programId='bbbbbbbbbbbbbbbbbbbbbbbb';
const link=`https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}&emailToken=test-token`;
const query={email,verificationId,programId,submittedAt:Date.now()-2000,usedMessageIds:[] as string[]};
const message=(uid='one',url=link)=>({uid,date:new Date().toISOString(),from:[{address:'verify@sheerid.com'}],message:'<a href="'+url.replace(/&/g,'&amp;')+'">Verify</a>'});
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
async function fixture(options:{messages?:any[];profileEmail?:string;failRefresh?:boolean;response?:unknown;httpStatus?:number}={}){
 const root=await mkdtemp(join(tmpdir(),'outlook-pool-')),path=join(root,'pool.txt');
 await writeFile(path,email+'|private-password|initial-refresh|'+clientId+'\n'+other+'|other-password|other-refresh|'+clientId);
 let reads=0;const bodies:any[]=[],urls:string[]=[];
 const fetcher=async(input:any,init:any)=>{
  const url=String(input);urls.push(url);reads++;
  assert.equal(url,'https://tools.dongvanfb.net/api/graph_messages');assert.equal(init.method,'POST');assert.equal(init.redirect,'error');
  const body=JSON.parse(init.body);bodies.push(body);
  await new Promise(resolve=>setTimeout(resolve,5));
  if(options.failRefresh)return json({status:false,message:'private-password initial-refresh must never escape'});
  if(options.response!==undefined)return json(options.response,options.httpStatus??200);
  return json({status:true,email:options.profileEmail??body.email,password:'private-password',messages:options.messages??[message()]},options.httpStatus??200);
 };
 const pool=new OutlookPool(async()=>path,fetcher as typeof fetch);
 return {pool,path,root,fetcher,requests:()=>({reads,bodies,urls})};
}

test('pool accepts four columns, indexes exact addresses and excludes passwords',()=>{
 const p=parseOutlookPool(`\uFEFF${email}|secret-password|refresh|${clientId}\r\n\r\n${email.toUpperCase()}|changed-password|refresh|${clientId}`);
 assert.equal(p.size,1);assert(!JSON.stringify([...p.values()]).includes('password'));assert.throws(()=>parseOutlookPool(`${email}|pw|refresh|invalid`),/outlook_pool_invalid/);
 assert.throws(()=>parseOutlookPool(`${email}|pw|refresh|${clientId}\n${email}|pw|different|${clientId}`),/outlook_account_conflict/);
});
test('concurrent profiles share in-flight vendor requests per account without sending passwords',async()=>{
 const f=await fixture();const [one,two]=await Promise.all([f.pool.mailbox(email),f.pool.mailbox(other)]);
 await Promise.all(Array.from({length:20},(_,i)=>(i%2?one:two).status()));
 assert.equal(f.requests().reads,2);
 assert(f.requests().bodies.every(b=>!('password' in b)&&Object.keys(b).length===4&&b.list_mail==='all'));
 assert.deepEqual(f.requests().bodies.map(b=>b.email).sort(),[email,other].sort());
 assert.equal(await readFile(f.path,'utf8'),email+'|private-password|initial-refresh|'+clientId+'\n'+other+'|other-password|other-refresh|'+clientId);
});

test('missing and mismatched mailboxes fail safely and vendor responses never leak secrets',async()=>{
 const f=await fixture();await assert.rejects(f.pool.mailbox('missing@outlook.com'),/outlook_account_missing/);assert.equal(f.requests().reads,0);
 const mismatch=await fixture({profileEmail:other});await assert.rejects((await mismatch.pool.mailbox(email)).status(),/outlook_mailbox_mismatch/);
 const rejected=await fixture({failRefresh:true});await assert.rejects((await rejected.pool.mailbox(email)).status(),(e:any)=>e.code==='outlook_authorization_failed'&&e.reason==='vendor_rejected'&&!String(e).includes('private-password'));
 assert.equal(rejected.requests().reads,1);
 for(const response of [{status:true,email,messages:'invalid'},{status:true,messages:[]},{}]){
  const bad=await fixture({response});await assert.rejects((await bad.pool.mailbox(email)).status(),(e:any)=>typeof e.code==='string'&&e.code.startsWith('outlook_'));
 }
 const http=await fixture({httpStatus:503});await assert.rejects((await http.pool.mailbox(email)).status(),(e:any)=>e.code==='outlook_graph_failed'&&e.httpStatus===503);
 assert.equal(http.requests().reads,1);
});

test('vendor links require exact sender, date, session and emailToken; used messages stay consumed',async()=>{
 const entries=[message('valid'),{...message('wrong-recipient'),to:[{address:'student+alias@outlook.com'}]},message('result','https://services.sheerid.com/verify/'+programId+'/?verificationId='+verificationId+'&rr=1'),message('other-session',link.replace(verificationId,'cccccccccccccccccccccccc')),{...message('old'),date:'2000-01-01T00:00:00Z'},{...message('sender'),from:[{address:'fake@evil.example'}]}];
 const f=await fixture({messages:entries}),mail=await f.pool.mailbox(email);const found=await mail.findVerificationMessage(query);assert(found);assert.equal(found.url,link);assert(found.messageId.startsWith('outlook:'));assert(!found.messageId.includes(email));
 assert.equal(await mail.findVerificationMessage({...query,usedMessageIds:[found.messageId]}),null);
 await assert.rejects(mail.findVerificationMessage({...query,email:other}),/outlook_mailbox_mismatch/);
 const noRecipient=await fixture({messages:[message()]});
 assert.equal(await(await noRecipient.pool.mailbox(email)).findVerificationMessage({...query,recipientEmail:'student+alias@outlook.com'}),null);
});

test('ambiguous verification links cannot be silently accepted and folder-local IDs stay distinct',async()=>{
 const ambiguous=await fixture({messages:[message('one'),message('two',link.replace('test-token','different'))]});
 await assert.rejects((await ambiguous.pool.mailbox(email)).findVerificationMessage(query),/outlook_message_ambiguous/);
 const f=await fixture();const first=await(await f.pool.mailbox(email)).findVerificationMessage(query);
 const second=await(await f.pool.mailbox(other)).findVerificationMessage({...query,email:other});
 assert(first&&second);assert.notEqual(first.messageId,second.messageId);
});

test('live vendor shape without UID, string sender and local date is matched by exact session and has a stable ID',async()=>{
 const entry={date:'07:35 - 10/08/2026',from:'SheerID <verify@sheerid.com>',message:'<a href="'+link.replace(/&/g,'&amp;')+'">Verify</a>'};
 const f=await fixture({messages:[entry]}),mail=await f.pool.mailbox(email);
 const found=await mail.findVerificationMessage(query);assert(found);assert.equal(found.url,link);
 assert.equal(await mail.findVerificationMessage({...query,usedMessageIds:[found.messageId]}),null);
 const wrong=await fixture({messages:[{...entry,message:entry.message.replace(verificationId,'cccccccccccccccccccccccc')}]});
 assert.equal(await(await wrong.pool.mailbox(email)).findVerificationMessage(query),null);
});

test('pool reloads updated credentials for new jobs, keeping the source file intact',async()=>{
 const f=await fixture();await(await f.pool.mailbox(email)).status();
 await writeFile(f.path,email+'|unchanged-password|replacement-refresh|'+clientId);
 await(await f.pool.mailbox(email)).status();assert.equal(f.requests().reads,2);assert.equal(f.requests().bodies.at(-1).refresh_token,'replacement-refresh');
 assert((await readFile(f.path,'utf8')).includes('replacement-refresh'));
});

test('queue picks the Outlook mailbox from the reserved student and keeps profiles isolated',async()=>{
 const root=await mkdtemp(join(tmpdir(),'outlook-queue-')),path=join(root,'students.txt');
 const record=(email:string)=>({schoolName:'Test School',firstName:'Test',lastName:'Student',birthMonth:1,birthDay:2,birthYear:2000,email});
 await writeFile(path,serializeStudentRecords([record(email),record(other)]));
 const selections:string[]=[],reads:string[]=[];
 const service=new StudentVerificationService(join(root,'jobs.json'),()=>{throw Error('no browser');},async address=>{assert(address);selections.push(address);return {status:async()=>({connected:true,email:address}),findVerificationMessage:async q=>{reads.push(q.email);assert.equal(q.email,q.recipientEmail);return {messageId:`${address}-message`,url:link};}};},async()=>{},1000);
 const browser=():StudentBrowser=>{let opened=false;return {attach:async()=>{},accountEmail:async()=>'',openForm:async()=>({verificationId,programId}),fill:async()=>{},submit:async()=>{},status:async()=>({step:opened?'success':'emailLoop',errorIds:[],verified:opened,offerGranted:false}),openEmailLink:async()=>{opened=true;},disconnect:async()=>{}};};
 // Unique session IDs in real browsers; run serially here to keep the mailbox
 // routing assertion independent of the service's cross-job session guard.
 await service.startFromQueue({path,profileId:'one',mailboxFromRecord:true,mailRouteConfirmed:true,flowRunLimit:1},browser());
 for(let i=0;i<100&&!(await service.status()).every(j=>j.state==='verified');i++)await new Promise(r=>setTimeout(r,5));
 const second=browser();second.openForm=async()=>({verificationId:'cccccccccccccccccccccccc',programId});
 await service.startFromQueue({path,profileId:'two',mailboxFromRecord:true,mailRouteConfirmed:true,flowRunLimit:1},second);
 for(let i=0;i<100&&!(await service.status()).every(j=>j.state==='verified');i++)await new Promise(r=>setTimeout(r,5));
 assert.deepEqual(selections,[email,other]);assert.deepEqual(reads,[email,other]);assert((await service.status()).every(j=>j.state==='verified'));assert.equal(await readFile(path,'utf8'),'');await service.stop();
});
test('an unknown Outlook account leaves student data untouched and starts no browser',async()=>{
 const root=await mkdtemp(join(tmpdir(),'outlook-missing-')),path=join(root,'students.txt');const text=serializeStudentRecords([{schoolName:'Test',firstName:'A',lastName:'B',birthMonth:1,birthDay:1,birthYear:2000,email}]);await writeFile(path,text);
 const service=new StudentVerificationService(join(root,'jobs.json'),()=>{throw Error('no browser');},async()=>{throw new OutlookError('outlook_account_missing');});
 await assert.rejects(service.startFromQueue({path,profileId:'one',mailboxFromRecord:true,mailRouteConfirmed:true},{} as StudentBrowser),/outlook_account_missing/);assert.equal(await readFile(path,'utf8'),text);assert.equal((await service.status()).length,0);
});

test('each later poll and Operator restart gets fresh vendor messages without caching old results',async()=>{
 const f=await fixture();await(await f.pool.mailbox(email)).status();await(await f.pool.mailbox(email)).status();
 assert.equal(f.requests().reads,2);
 const restarted=new OutlookPool(async()=>f.path,f.fetcher as typeof fetch);
 await(await restarted.mailbox(email)).status();assert.equal(f.requests().reads,3);
});

test('authentication failure restores unused student data before any browser action',async()=>{
 const f=await fixture({failRefresh:true}),path=join(f.root,'students.txt');
 const text=serializeStudentRecords([{schoolName:'Test',firstName:'A',lastName:'B',birthMonth:1,birthDay:1,birthYear:2000,email}]);
 await writeFile(path,text);let browserCalls=0;
 const service=new StudentVerificationService(join(f.root,'jobs.json'),()=>{browserCalls++;throw Error('must not open');},address=>f.pool.mailbox(address!));
 const unexpected=async():Promise<never>=>{browserCalls++;throw Error('must not reach browser');};
 const browser:StudentBrowser={attach:unexpected,accountEmail:unexpected,openForm:unexpected,fill:unexpected,submit:unexpected,status:unexpected,openEmailLink:unexpected,disconnect:unexpected};
 await assert.rejects(service.startFromQueue({path,profileId:'one',mailboxFromRecord:true,mailRouteConfirmed:true},browser),/outlook_authorization_failed/);
 assert.equal(browserCalls,0);assert.equal(await readFile(path,'utf8'),text);
 const jobs=await service.status();assert.equal(jobs.length,1);assert.equal(jobs[0].state,'failed');assert.equal(jobs[0].submittedAt,undefined);
});

test('cancelled reader stops waiting while another profile keeps its shared mailbox request',async()=>{
 const f=await fixture(),mail=await f.pool.mailbox(email),controller=new AbortController();
 const first=mail.status(controller.signal);const rejected=assert.rejects(first,/outlook_cancelled/);
 const second=mail.status();controller.abort();await rejected;
 assert.equal((await second).connected,true);assert.equal(f.requests().reads,1);
});

test('mail pipeline completes two successive jobs through the vendor adapter and opens only each current session link',async()=>{
 const nextId='dddddddddddddddddddddddd',nextLink=link.replace(verificationId,nextId);
 const entries=[{from:'verify@sheerid.com',date:'07:35 - 10/08/2026',message:'<a href="'+link+'">Verify</a>'}];
 const f=await fixture({messages:entries}),path=join(f.root,'students.txt');
 const record=(firstName:string)=>({schoolName:'Test School',firstName,lastName:'Student',birthMonth:1,birthDay:2,birthYear:2000,email});
 await writeFile(path,serializeStudentRecords([record('First'),record('Second')]));
 const opened:string[]=[];
 const service=new StudentVerificationService(join(f.root,'jobs.json'),()=>{throw Error('browser must be supplied');},address=>f.pool.mailbox(address!),async()=>{},2000);
 const browser=(id:string,url:string):StudentBrowser=>{let verified=false;return {attach:async()=>{},accountEmail:async()=>'',openForm:async()=>({verificationId:id,programId}),fill:async()=>{},submit:async()=>{},status:async()=>({step:verified?'success':'emailLoop',errorIds:[],verified,offerGranted:false}),openEmailLink:async actual=>{assert.equal(actual,url);opened.push(actual);verified=true;},disconnect:async()=>{}};};
 for(const [index,id,url] of [[0,verificationId,link],[1,nextId,nextLink]] as const){
  if(index)entries.push({from:'verify@sheerid.com',date:'07:36 - 10/08/2026',message:'<a href="'+url+'">Verify</a>'});
  await service.startFromQueue({path,profileId:'profile-'+index,mailboxFromRecord:true,mailRouteConfirmed:true,flowRunLimit:1},browser(id,url));
  for(let poll=0;poll<100&&!(await service.status()).every(job=>job.state==='verified'&&job.consumed);poll++)await new Promise(resolve=>setTimeout(resolve,5));
  assert((await service.status()).every(job=>job.state==='verified'&&job.consumed));
 }
 assert.deepEqual(opened,[link,nextLink]);assert.equal(await readFile(path,'utf8'),'');assert.equal(f.requests().reads,4);
 const jobs=await service.status();assert.notEqual(jobs[0].messageId,jobs[1].messageId);await service.stop();
});

test('mail diagnostics distinguish missing delivery from wrong session without exposing credentials or links',async()=>{
 const f=await fixture({messages:[{...message('microsoft'),from:[{address:'no-reply@microsoft.com'}]},message()]}),mail=await f.pool.mailbox(email);
 const otherId='eeeeeeeeeeeeeeeeeeeeeeee';
 await Promise.all([mail.findVerificationMessage(query),mail.findVerificationMessage({...query,verificationId:otherId})]);
 const current=mail.readDiagnostics(verificationId)!,other=mail.readDiagnostics(otherId)!;
 assert.equal(current.totalMessages,2);assert.equal(current.senderMessages,1);assert.equal(current.sessionMessages,1);assert.equal(other.sessionMessages,0);
 const progress=mailboxReadProgress(other)!;assert(progress.includes('2 thư'));assert(progress.includes('0 thư có link đúng phiên'));
 assert(!JSON.stringify({current,other,progress}).includes(email));assert(!progress.includes('test-token'));assert(!progress.includes('private-password'));
 current.totalMessages=999;assert.equal(mail.readDiagnostics(verificationId)!.totalMessages,2);
 const absent=await fixture({messages:[{...message(),from:[{address:'no-reply@microsoft.com'}]}]}),absentMail=await absent.pool.mailbox(email);
 assert.equal(await absentMail.findVerificationMessage(query),null);
 assert(mailboxReadProgress(absentMail.readDiagnostics(verificationId))!.includes('0 thư từ SheerID'));
});

test('email wait records the delivered message count and keeps it visible after timeout without resubmitting',async()=>{
 const f=await fixture({messages:[{...message(),from:[{address:'no-reply@microsoft.com'}]}]}),path=join(f.root,'students.txt');
 await writeFile(path,serializeStudentRecords([{schoolName:'Test',firstName:'A',lastName:'B',birthMonth:1,birthDay:1,birthYear:2000,email}]));
 let submits=0,opened=0;
 const browser:StudentBrowser={attach:async()=>{},accountEmail:async()=>'',openForm:async()=>({verificationId,programId}),fill:async()=>{},submit:async()=>{submits++;},status:async()=>({step:'emailLoop',errorIds:[],verified:false,offerGranted:false}),openEmailLink:async()=>{opened++;},disconnect:async()=>{}};
 const service=new StudentVerificationService(join(f.root,'jobs.json'),()=>browser,address=>f.pool.mailbox(address!),async()=>{await new Promise(resolve=>setTimeout(resolve,10));},100);
 await service.startFromQueue({path,profileId:'waiting-profile',mailboxFromRecord:true,mailRouteConfirmed:true,flowRunLimit:1},browser);
 for(let poll=0;poll<100&&(await service.status())[0].state!=='unknown';poll++)await new Promise(resolve=>setTimeout(resolve,5));
 const job=(await service.status())[0];assert.equal(job.state,'unknown');assert(job.message.includes('0 thư từ SheerID'));assert(job.message.includes('API chưa trả link mới'));
 assert.equal(submits,1);assert.equal(opened,0);assert.equal(job.consumed,undefined);await service.stop();
});
