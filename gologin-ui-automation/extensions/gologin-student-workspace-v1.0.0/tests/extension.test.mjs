import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PdfAssembler,PdfBridgeClient} from '../pdf-bridge-client.js';
import {emailFor,sixLines,pdfInput,focusWorkspace,canGenerate,canComplete,acceptState,attachmentFeedback,validEmail,checkedEmail} from '../core.js';
import {QueueClient} from '../queue-client.js';
import {placePdfOnPage,placePdfsOnPage,validAttachmentSelection} from '../page-attachment.js';

const id='e08a6f39-b031-437a-8208-32bd0d4fdaf8';
// Opaque transport bytes, deliberately NOT a generated or parsed PDF.
const bytes=new Uint8Array([0,255,17,9,22,38,99,12]);
const encoded=data=>Buffer.from(data).toString('base64');
const digest=async data=>Buffer.from(await crypto.subtle.digest('SHA-256',data)).toString('hex');
function chunk(index,data){return {type:'pdf_chunk',request_id:id,chunk_index:index,data:encoded(data)};}
function complete(extra={}){return {status:'complete',request_id:id,chunk_count:2,file_name:'opaque-test.pdf',...extra};}
function events(){const listeners=[];return {addListener:fn=>listeners.push(fn),emit:value=>listeners.forEach(fn=>fn(value))};}
function fakeRuntime(handle) {
  const runtime={ports:[],connectNative(name){
    const port={name,onMessage:events(),onDisconnect:events(),disconnected:false,
      postMessage(message){queueMicrotask(()=>handle(port,message));},
      disconnect(){if(!port.disconnected){port.disconnected=true;port.onDisconnect.emit();}}};runtime.ports.push(port);return port;
  }};return runtime;
}
test('manifest MV3, exact name/version, minimum permissions, no remote access',async()=>{
  const m=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url),'utf8'));
  assert.equal(m.name,'GoLogin Student Workspace');assert.equal(m.version,'1.0.0');assert.equal(m.manifest_version,3);
  assert.deepEqual(m.permissions.sort(),['activeTab','clipboardWrite','downloads','nativeMessaging','scripting','sidePanel','storage','tabs']);
  assert.equal(m.side_panel.default_path,'workspace.html?view=sidepanel');
  assert.equal(m.action.default_popup,undefined);assert.equal(m.content_scripts,undefined);assert.equal(m.host_permissions,undefined);
});
test('ASCII derived email ignores source email and six lines excludes email',()=>{
  const record={school:'Fixture school',first_name:'Đặng',last_name:'Lê Smith',birth_month:'January',birth_day:'15',birth_year:'2003',email:'ignored@invalid.test'};
  assert.equal(emailFor(record),'dang.lesmith@usm.edu');
  assert.equal(sixLines(record),'Fixture school\nĐặng\nLê Smith\nJanuary\n15\n2003');
  assert.equal(pdfInput(record).birth_month,1);
  assert.throws(()=>emailFor({...record,first_name:'王'}),/NAME_NOT_ASCII_CONVERTIBLE/);
});
test('invalid PDF birth date rejected',()=>assert.throws(()=>pdfInput({birth_month:'2',birth_day:'30',birth_year:'2003'}),/INVALID_BIRTH_DATE/));
test('custom email preserves dots, plus alias and case in public PDF input; legacy source ignored',()=>{
  const record={school:'Fixture',first_name:'Example',last_name:'Student',birth_month:'1',birth_day:'15',birth_year:'2003',email:'legacy@invalid.test'};
  const email='First.Last+Fall2026@Example.COM';
  assert.equal(checkedEmail(email),email);assert.equal(pdfInput(record,email).email,email);
  assert.equal(pdfInput(record).email,'example.student@usm.edu');assert.equal(sixLines(record).includes('@'),false);
});
test('email validation rejects malformed/oversize/header injection without silently normalizing',()=>{
  for(const email of ['',null,' a@b.com','a@b.com ','a b@c.com','a\r\n@b.com','a@@b.com','.a@b.com','a..b@c.com','a.@b.com','a@-b.com','a@b..com','a@localhost',`${'a'.repeat(65)}@b.com`]){
    assert.equal(validEmail(email),false);assert.throws(()=>checkedEmail(email),/INVALID_EMAIL/);
  }
  for(const email of ['a.b+tag@example.com','A.B+Alias@Sub.Example.COM','a-b_c@example.co.uk'])assert.equal(validEmail(email),true);
});
test('state guards lock Generate and Complete during every busy/error state',()=>{
  for(const phase of ['booting','connecting_queue','claiming','generating_pdf','completing','empty','identity_collision','queue_error']){
    assert.equal(canGenerate({phase,record:{}}),false);assert.equal(canComplete({phase,record:{}}),false);
  }
  assert.equal(canGenerate({phase:'ready',record:{}}),true);
  assert.equal(canComplete({phase:'pdf_bridge_error',record:{}}),true);
  assert.equal(canGenerate({phase:'ready',record:{},pendingCompletion:true}),false);
  assert.equal(canGenerate({phase:'ready',record:{},attachmentBusy:true}),false);
});
test('worker restart epoch permits fresh state; stale replies in same worker rejected',()=>{
  const current={workerEpoch:'old',revision:15};
  assert.equal(acceptState(current,{workerEpoch:'old',revision:14}),false);
  assert.equal(acceptState(current,{workerEpoch:'new',revision:0}),true);
  assert.equal(acceptState(current,{workerEpoch:'old',revision:16}),true);
});
test('workspace icon focus coalesces duplicates and creates only when missing',async()=>{
  let tabs=[],creates=0;
  const api={runtime:{getURL:()=> 'chrome-extension://test/workspace.html'},tabs:{query:async()=>tabs,
    create:async({url})=>{creates++;const t={id:creates,windowId:1,url};tabs.push(t);return t;},
    update:async()=>{},remove:async ids=>{tabs=tabs.filter(t=>!ids.includes(t.id));}},windows:{update:async()=>{}}};
  await focusWorkspace(api);await focusWorkspace(api);assert.equal(creates,1);
  tabs.push({id:7,windowId:1,url:'chrome-extension://test/workspace.html#duplicate'});
  await focusWorkspace(api);assert.equal(tabs.length,1);
});
test('out-of-order chunks decoded, size and SHA verified without PDF inspection',async()=>{
  const assembler=new PdfAssembler(id);assembler.accept(complete({size:bytes.length,sha256:await digest(bytes)}));
  assembler.accept(chunk(1,bytes.slice(3)));assembler.accept(chunk(0,bytes.slice(0,3)));
  const result=await assembler.finish();assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()),bytes);
  assert.equal(result.blob.type,'application/pdf');assert.equal(result.sha256,await digest(bytes));assert.equal(assembler.parts.size,0);
});
test('chunks may precede complete; unsafe filename is sanitized',async()=>{
  const a=new PdfAssembler(id);a.accept(chunk(0,bytes));a.accept({status:'complete',request_id:id,chunk_count:1,file_name:'../../bad:name'});
  const result=await a.finish();assert.equal(result.fileName.includes('/'),false);assert.equal(result.fileName.includes(':'),false);
});
test('missing chunk rejected',async()=>{const a=new PdfAssembler(id);a.accept(complete());a.accept(chunk(0,bytes));await assert.rejects(a.finish(),/PDF_MISSING_CHUNK/);});
test('duplicate chunk rejected',()=>{const a=new PdfAssembler(id);a.accept(chunk(0,bytes));assert.throws(()=>a.accept(chunk(0,bytes)),/PDF_DUPLICATE_CHUNK/);});
test('foreign request ID rejected',()=>assert.throws(()=>new PdfAssembler(id).accept({...complete(),request_id:crypto.randomUUID()}),/PDF_REQUEST_ID_MISMATCH/));
test('invalid indices, count and encoding rejected',()=>{
  assert.throws(()=>new PdfAssembler(id).accept(chunk(-1,bytes)),/PDF_CHUNK_INDEX_INVALID/);
  assert.throws(()=>new PdfAssembler(id).accept(complete({chunk_count:0})),/PDF_CHUNK_COUNT_INVALID/);
  assert.throws(()=>new PdfAssembler(id).accept({...chunk(0,bytes),data:'@invalid'}),/PDF_BASE64_INVALID/);
  const a=new PdfAssembler(id);a.accept(chunk(3,bytes));assert.throws(()=>a.accept(complete()),/PDF_CHUNK_INDEX_INVALID/);
});
test('SHA and size mismatches rejected',async()=>{
  for(const [metadata,code] of [[{sha256:'0'.repeat(64)},'PDF_HASH_MISMATCH'],[{size:7},'PDF_SIZE_MISMATCH']]) {
    const a=new PdfAssembler(id);a.accept(complete(metadata));a.accept(chunk(0,bytes.slice(0,3)));a.accept(chunk(1,bytes.slice(3)));await assert.rejects(a.finish(),new RegExp(code));
  }
});
test('PDF disconnect authorization failure is recoverable on next click, no auto retry',async()=>{
  let failure=true;
  const runtime=fakeRuntime((port,message)=>{if(failure)port.disconnect();else{port.onMessage.emit({...complete({chunk_count:1}),request_id:message.request_id});port.onMessage.emit({...chunk(0,bytes),request_id:message.request_id});}});
  const client=new PdfBridgeClient(runtime,1000);await assert.rejects(client.request({}),/PDF_BRIDGE_UNAUTHORIZED/);
  assert.equal(runtime.ports.length,1);failure=false;await client.request({});assert.equal(runtime.ports.length,2);
});
test('PDF timeout bounded and double click blocked',async()=>{
  const client=new PdfBridgeClient(fakeRuntime(()=>{}),15);const first=client.request({});
  await assert.rejects(client.request({}),/PDF_BUSY/);await assert.rejects(first,/PDF_TIMEOUT/);
});
test('missing PDF chunks timeout as missing, never success',async()=>{
  const client=new PdfBridgeClient(fakeRuntime((port,message)=>port.onMessage.emit({...complete(),request_id:message.request_id})),15);
  await assert.rejects(client.request({}),/PDF_MISSING_CHUNK/);
});
test('Queue request IDs verified and parallel native requests blocked',async()=>{
  const runtime=fakeRuntime((port,message)=>port.onMessage.emit({ok:true,request_id:message.request_id,status:'empty'}));
  const q=new QueueClient(runtime);const first=q.request('get_or_claim_current',{});
  await assert.rejects(q.request('get_or_claim_current',{}),/QUEUE_BUSY/);assert.equal((await first).status,'empty');
  runtime.ports[0].postMessage=()=>{};
  const pending=q.request('heartbeat',{});runtime.ports[0].onMessage.emit({request_id:'wrong'});await assert.rejects(pending,/QUEUE_PROTOCOL_ERROR/);
});
test('no production source reads by test fixtures, no console statements in extension modules',async()=>{
  for(const file of ['service-worker.js','workspace.js','queue-client.js','pdf-bridge-client.js','page-attachment.js','db.js','clipboard.js','core.js']){
    const source=await readFile(new URL(`../${file}`,import.meta.url),'utf8');assert.equal(/console\s*\./.test(source),false);
  }
});
test('page file transport pins bounded chunks to an exact authorized document',async()=>{
  const messages=[];let config;
  const api={tabs:{query:async()=>[{id:7,url:'https://fixture.invalid/upload'}],sendMessage:async(id,message,target)=>{messages.push({id,message,target});return {ok:true};}},scripting:{executeScript:async args=>{config=args.args[0];return [{frameId:0,documentId:'exact-doc',result:{ok:true}}];}}};
  const opaque=new Uint8Array(450000).fill(17);
  const result=await placePdfOnPage(api,{fileName:'fixture.pdf',createdAt:new Date().toISOString(),blob:new Blob([opaque])},1);
  assert.equal(result.host,'fixture.invalid');assert.equal(config.chunkCount,3);
  const chunks=messages.filter(r=>r.message.kind==='chunk');
  assert.equal(chunks.length,3);assert.ok(chunks.every(r=>r.message.data.length<=262144));
  assert.ok(messages.every(r=>r.id===7 && r.target.documentId==='exact-doc'));
  assert.equal(Buffer.concat(chunks.map(r=>Buffer.from(r.message.data,'base64'))).length,opaque.length);
  assert.equal(messages.at(-1).message.kind,'finish');
});
test('attachment rejects special pages before touching file bytes',async()=>{
  const api={tabs:{query:async()=>[{id:1,url:'chrome://extensions'}]}};
  await assert.rejects(placePdfOnPage(api,{},1),/ATTACH_WEBPAGE_REQUIRED/);
});
test('attachment reports missing activeTab permission and cancels interrupted document transfer',async()=>{
  const denied={tabs:{query:async()=>[{id:1,url:'https://fixture.invalid'}]},scripting:{executeScript:async()=>{throw new Error('denied');}}};
  const pdf={fileName:'fixture.pdf',createdAt:new Date().toISOString(),blob:new Blob([bytes])};
  await assert.rejects(placePdfOnPage(denied,pdf,1),/ATTACH_PERMISSION_REQUIRED/);
  const kinds=[];
  const interrupted={tabs:{query:denied.tabs.query,sendMessage:async(id,m)=>{kinds.push(m.kind);if(m.kind==='chunk')return {ok:false};return {ok:true};}},scripting:{executeScript:async()=>[{frameId:0,documentId:'old-doc',result:{ok:true}}]}};
  await assert.rejects(placePdfOnPage(interrupted,pdf,1),/ATTACH_TRANSFER_ERROR/);
  assert.deepEqual(kinds,['ping','chunk','cancel']);
});
test('attachment distinguishes page feedback codes and never echoes raw exception data',()=>{
  assert.match(attachmentFeedback('ATTACH_HELPER_HIDDEN'),/ATTACH_HELPER_HIDDEN/);
  assert.match(attachmentFeedback('ATTACH_CHUNK_REJECTED'),/ATTACH_CHUNK_REJECTED/);
  assert.match(attachmentFeedback('ATTACH_PERMISSION_REQUIRED'),/Bấm icon/);
  assert.equal(attachmentFeedback('raw sensitive exception').includes('raw sensitive exception'),false);
});
test('attachment falls back to exact-document script when message receiver is unavailable',async()=>{
  const actions=[];
  const api={tabs:{query:async()=>[{id:7,url:'https://fixture.invalid/upload'}],sendMessage:async()=>{throw new Error('receiver missing');}},scripting:{executeScript:async args=>{
    actions.push(args);
    return [{frameId:0,documentId:'pinned',result:{ok:true}}];
  }}};
  await placePdfOnPage(api,{fileName:'fixture.pdf',createdAt:new Date().toISOString(),blob:new Blob([bytes])},1);
  assert.deepEqual(actions.slice(1).map(a=>a.args[0].kind),['ping','chunk','finish']);
  assert.ok(actions.slice(1).every(a=>a.target.documentIds[0]==='pinned'));
});
test('attachment preserves safe receiver error and aborts fallback on navigation',async()=>{
  const api={tabs:{query:async()=>[{id:7,url:'https://fixture.invalid'}],sendMessage:async()=>({ok:false,error:'ATTACH_HELPER_REMOVED'})},scripting:{executeScript:async()=>[{frameId:0,documentId:'pinned',result:{ok:true}}]}};
  const pdf={fileName:'fixture.pdf',createdAt:new Date().toISOString(),blob:new Blob([bytes])};
  await assert.rejects(placePdfOnPage(api,pdf,1),/ATTACH_HELPER_REMOVED/);
  api.tabs.sendMessage=async()=>{throw new Error('missing');};
  api.scripting.executeScript=async args=>{if(args.target.documentIds)throw new Error('navigated');return [{frameId:0,documentId:'pinned',result:{ok:true}}];};
  await assert.rejects(placePdfOnPage(api,pdf,1),/ATTACH_PAGE_CHANGED/);
});
test('attachment refuses hidden helper and unavailable document ID before sending bytes',async()=>{
  let sent=0;
  const api={tabs:{query:async()=>[{id:7,url:'https://fixture.invalid'}],sendMessage:async()=>{sent++;}},scripting:{executeScript:async()=>[{frameId:0,documentId:'pinned',result:{ok:false,error:'ATTACH_HELPER_HIDDEN'}}]}};
  const pdf={fileName:'fixture.pdf',createdAt:new Date().toISOString(),blob:new Blob([bytes])};
  await assert.rejects(placePdfOnPage(api,pdf,1),/ATTACH_HELPER_HIDDEN/);
  api.scripting.executeScript=async()=>[{frameId:0,result:{ok:true}}];
  await assert.rejects(placePdfOnPage(api,pdf,1),/ATTACH_DOCUMENT_ID_UNAVAILABLE/);
  assert.equal(sent,0);
});
function attachmentPair(){return ['transcript','enrollment_verification'].map((kind,index)=>({id:`fixture-${index}`,request_id:'fixture-pair',recordId:'STU-000001',ownerId:'fixture-owner',kind,fileName:`fixture-${index}.pdf`,createdAt:new Date().toISOString(),blob:new Blob([new Uint8Array(index?220000:450000).fill(index+1)])}));}
test('multi-file selection accepts either single or one whole pair and refuses mixed ownership/records/requests',()=>{
  const pair=attachmentPair();assert.equal(validAttachmentSelection(pair),true);
  assert.equal(validAttachmentSelection([pair[0]]),true);assert.equal(validAttachmentSelection([pair[1]]),true);
  for(const change of [{id:pair[0].id},{request_id:'another'},{ownerId:'other'},{recordId:'STU-OTHER'},{kind:'transcript'},{request_id:undefined}])assert.equal(validAttachmentSelection([pair[0],{...pair[1],...change}]),false);
  assert.equal(validAttachmentSelection([]),false);assert.equal(validAttachmentSelection([...pair,pair[0]]),false);
});
test('pair transport pins both file streams to one helper/document and finishes once after all chunks',async()=>{
  const messages=[];let config,installs=0;
  const api={tabs:{query:async()=>[{id:7,url:'https://fixture.invalid/upload'}],sendMessage:async(id,message,target)=>{messages.push({message,target});return {ok:true};}},scripting:{executeScript:async args=>{installs++;config=args.args[0];return [{frameId:0,documentId:'one-doc',result:{ok:true}}];}}};
  const pair=attachmentPair();const result=await placePdfsOnPage(api,pair,1);
  assert.equal(installs,1);assert.equal(result.fileCount,2);assert.equal(config.files.length,2);
  assert.ok(messages.every(m=>m.target.documentId==='one-doc'));
  for(const file_index of [0,1]){
    const chunks=messages.map(m=>m.message).filter(m=>m.kind==='chunk' && m.file_index===file_index);
    assert.deepEqual(chunks.map(m=>m.index),Array.from({length:config.files[file_index].chunkCount},(_,i)=>i));
    assert.deepEqual(Buffer.concat(chunks.map(m=>Buffer.from(m.data,'base64'))),Buffer.from(await pair[file_index].blob.arrayBuffer()));
  }
  assert.equal(messages.filter(m=>m.message.kind==='finish').length,1);assert.equal(messages.at(-1).message.kind,'finish');
});
test('interrupted second attachment file cancels the entire helper instead of finishing a partial selection',async()=>{
  const kinds=[];
  const api={tabs:{query:async()=>[{id:7,url:'https://fixture.invalid/upload'}],sendMessage:async(id,message)=>{kinds.push(message.kind);return message.kind==='chunk' && message.file_index===1?{ok:false,error:'ATTACH_CHUNK_REJECTED'}:{ok:true};}},scripting:{executeScript:async()=>[{frameId:0,documentId:'one-doc',result:{ok:true}}]}};
  await assert.rejects(placePdfsOnPage(api,attachmentPair(),1),/ATTACH_CHUNK_REJECTED/);
  assert.equal(kinds.includes('finish'),false);assert.equal(kinds.at(-1),'cancel');
});
