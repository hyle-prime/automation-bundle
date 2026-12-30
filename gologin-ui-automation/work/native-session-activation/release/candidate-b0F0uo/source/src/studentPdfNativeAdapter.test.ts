import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { webcrypto, createHash } from 'node:crypto';

const source = (await readFile(new URL('../extensions/chatgpt-login-helper/extension_adapter.js', import.meta.url), 'utf8')) + '\n' +
  (await readFile(new URL('../extensions/chatgpt-login-helper/student_pdf_native_adapter.js', import.meta.url), 'utf8'));
const record = { schoolName: 'University of Southern Mississippi', firstName: 'Ada', lastName: 'Student', birthMonth: 2, birthDay: 14, birthYear: 2005, email: 'private@example.com' };
const id = '12345678-1234-4123-8123-123456789abc';
function fixture(digest = webcrypto.subtle.digest.bind(webcrypto.subtle)) {
  let receive!: (message: unknown) => void;
  let disconnect!: () => void;
  const sent: unknown[] = [];
  let host = '';
  const port = {
    onMessage: { addListener: (callback: typeof receive) => { receive = callback; }, removeListener: () => {} },
    onDisconnect: { addListener: (callback: typeof disconnect) => { disconnect = callback; }, removeListener: () => {} },
    postMessage: (message: unknown) => { sent.push(message); },
    disconnect: () => {}
  };
  const context: any = { crypto: { randomUUID: () => id, subtle: {digest} }, chrome: { runtime: { connectNative: (name: string) => { host = name; return port; } } },
    atob, Uint8Array, Blob, Date, setTimeout, clearTimeout, Promise, Object, Error, String };
  runInNewContext(source, context);
  return { adapter: context.StudentPdfNativeAdapter, sent, host: () => host, receive: (message: unknown) => receive(message), disconnect: () => disconnect() };
}
const complete = (body: string, count: number) => ({ request_id: id, status: 'complete', filename: 'result.pdf', content_type: 'application/pdf', chunk_count: count,
  byte_count: Buffer.byteLength(body), pages: 4, sha256: createHash('sha256').update(body).digest('hex') });

test('document adapter sends exactly the six requested fields and assembles out-of-order PDF chunks', async () => {
  const f = fixture();
  const pending = f.adapter.requestPdf(record, async (requestId: string) => assert.equal(requestId, id));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host(), 'com.local.document_bridge');
  assert.deepEqual(JSON.parse(JSON.stringify(f.sent[0])), { action: 'request_pdf', request_id: id, input: {
    school: record.schoolName, first_name: record.firstName, last_name: record.lastName,
    birth_month: 2, birth_day: 14, birth_year: 2005
  } });
  f.receive({ request_id: id, status: 'processing' });
  f.receive(complete('%PDF-body', 2));
  f.receive({ request_id: id, status: 'pdf_chunk', chunk_index: 1, data: btoa('body') });
  f.receive({ request_id: id, status: 'pdf_chunk', chunk_index: 0, data: btoa('%PDF-') });
  const pdf = await pending;
  assert.equal(pdf.filename, 'result.pdf');
  assert.equal(new TextDecoder().decode(pdf.bytes), '%PDF-body');
});

test('document adapter rejects duplicate chunks and invalid PDF without reporting success', async () => {
  const duplicate = fixture(); const duplicateResult = duplicate.adapter.requestPdf(record);
  await new Promise(resolve => setImmediate(resolve));
  duplicate.receive(complete('%PDF-body', 2));
  duplicate.receive({ request_id: id, status: 'pdf_chunk', chunk_index: 0, data: btoa('%PDF-') });
  duplicate.receive({ request_id: id, status: 'pdf_chunk', chunk_index: 0, data: btoa('%PDF-') });
  await assert.rejects(duplicateResult);
  const f = fixture(); const pending = f.adapter.requestPdf(record);
  await new Promise(resolve => setImmediate(resolve));
  f.receive(complete('not-a-pdf', 1));
  f.receive({ request_id: id, status: 'pdf_chunk', chunk_index: 0, data: btoa('not-a-pdf') });
  await assert.rejects(pending);
});

test('document adapter does not resend when the native port disconnects', async () => {
  const f = fixture(); const pending = f.adapter.requestPdf(record);
  await new Promise(resolve => setImmediate(resolve));
  f.receive(complete('%PDF-body', 2));
  f.receive({ request_id: id, status: 'pdf_chunk', chunk_index: 0, data: btoa('%PDF-') });
  f.disconnect();
  await assert.rejects(pending, /disconnected/);
  assert.equal(f.sent.length, 1);
});

test('document request is journaled before contacting the host and preserves names exactly', async () => {
  const f = fixture();
  const unmodified = { ...record, schoolName: '  University of Southern Mississippi  ', firstName: ' First ', lastName: ' Last ' };
  let release!: () => void;
  const saved = new Promise<void>(resolve => { release = resolve; });
  const pending = f.adapter.requestPdf(unmodified, () => saved);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 0); assert.equal(f.host(), '');
  release(); await new Promise(resolve => setImmediate(resolve));
  const input = (f.sent[0] as any).input;
  assert.equal(input.school, unmodified.schoolName); assert.equal(input.first_name, unmodified.firstName); assert.equal(input.last_name, unmodified.lastName);
  f.receive({ request_id: id, status: 'error', error: 'record_not_found' });
  await assert.rejects(pending, (error:any)=>error.documentReason==='native_host_error'&&!error.message.includes('record_not_found'));
  assert.equal(f.sent.length, 1);
});

test('cancelled document requests never contact the host', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  await assert.rejects(f.adapter.requestPdf(record, undefined, controller.signal), /cancelled/);
  assert.equal(f.sent.length, 0);
});

const pairMetadata = () => ({ request_id:id,status:'complete',files:[
  {...complete('%PDF-first',2),filename:'transcript.pdf',kind:'transcript'},
  {...complete('%PDF-second',2),filename:'enrollment.pdf',kind:'enrollment_verification'}
] });
const piece = (file_index: number,chunk_index: number,data: string) => ({request_id:id,status:'pdf_chunk',file_index,chunk_index,data:btoa(data)});

test('two-PDF request preserves six inputs and assembles interleaved chunks before and after metadata atomically', async () => {
  const f=fixture();let resolved=false;
  const pending=f.adapter.requestPdfs(record,async (requestId:string)=>assert.equal(requestId,id)).then((value:any)=>{resolved=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(f.host(),'com.local.document_bridge');
  assert.deepEqual(JSON.parse(JSON.stringify((f.sent[0] as any).input)),{school:record.schoolName,first_name:record.firstName,last_name:record.lastName,birth_month:2,birth_day:14,birth_year:2005});
  f.receive(piece(1,1,'second'));f.receive(piece(0,0,'%PDF-'));f.receive(pairMetadata());f.receive(piece(0,1,'first'));
  await new Promise(resolve=>setImmediate(resolve));assert.equal(resolved,false);
  f.receive(piece(1,0,'%PDF-'));
  const result=await pending;assert.equal(result.requestId,id);assert.equal(result.files.length,2);
  assert.deepEqual(Array.from(result.files,(file:any)=>new TextDecoder().decode(file.bytes)),['%PDF-first','%PDF-second']);
  assert.deepEqual(Array.from(result.files,(file:any)=>file.filename),['transcript.pdf','enrollment.pdf']);
  assert.equal(result.files[1].blob.type,'application/pdf');assert.equal(f.sent.length,1);
});

for(const scenario of ['missing_file','file_index','duplicate_pending','duplicate_chunk','metadata_twice','hash','header','filename','content_type','size','disconnect']) test(`two-PDF bridge fails closed on ${scenario} and never resends`,async()=>{
  const f=fixture();const pending=f.adapter.requestPdfs(record);const rejected=assert.rejects(pending,(error:any)=>error.requestId===id);
  await new Promise(resolve=>setImmediate(resolve));
  const metadata=pairMetadata();
  if(scenario==='missing_file')metadata.files.pop();
  if(scenario==='hash')metadata.files[1].sha256='0'.repeat(64);
  if(scenario==='filename')metadata.files[1].filename='../bad.pdf';
  if(scenario==='content_type')metadata.files[1].content_type='text/plain';
  if(scenario==='size')metadata.files[1].byte_count=4;
  if(scenario==='header')metadata.files[1]={...complete('NOTPDF-data',2),filename:'enrollment.pdf',kind:'enrollment_verification'};
  if(scenario==='duplicate_pending'){f.receive(piece(1,0,'%PDF-'));f.receive(piece(1,0,'%PDF-'));}
  else{
    f.receive(metadata);
    if(scenario==='file_index')f.receive(piece(2,0,'%PDF-'));
    else if(scenario==='metadata_twice')f.receive(metadata);
    else if(scenario==='disconnect'){f.receive(piece(0,0,'%PDF-'));f.disconnect();}
    else if(scenario==='duplicate_chunk'){f.receive(piece(1,0,'%PDF-'));f.receive(piece(1,0,'%PDF-'));}
    else if(['hash','header'].includes(scenario)){
      f.receive(piece(0,0,'%PDF-'));f.receive(piece(0,1,'first'));
      f.receive(piece(1,0,scenario==='header'?'NOTPD':'%PDF-'));f.receive(piece(1,1,scenario==='header'?'F-data':'second'));
    }
  }
  await rejected;assert.equal(f.sent.length,1);
});

test('two-PDF request journals before connection and cancellation after one file does not return partial results',async()=>{
 const f=fixture();const controller=new AbortController();let release!:()=>void;
 const saved=new Promise<void>(resolve=>{release=resolve;});const pending=f.adapter.requestPdfs(record,()=>saved,controller.signal);
 const rejected=assert.rejects(pending,/cancelled/);await new Promise(resolve=>setImmediate(resolve));assert.equal(f.sent.length,0);
 release();await new Promise(resolve=>setImmediate(resolve));f.receive(pairMetadata());f.receive(piece(0,0,'%PDF-'));f.receive(piece(0,1,'first'));
 controller.abort();await rejected;assert.equal(f.sent.length,1);
});

test('transcript request selects explicit kind independent of order and does not require enrollment chunks',async()=>{
 const f=fixture();const pending=f.adapter.requestTranscript(record);
 await new Promise(resolve=>setImmediate(resolve));
 const meta=pairMetadata();meta.files.reverse();
 f.receive(piece(0,0,'ignored'));f.receive(piece(1,1,'first'));f.receive(meta);f.receive(piece(1,0,'%PDF-'));
 const result=await pending;assert.equal(result.kind,'transcript');assert.equal(result.filename,'transcript.pdf');
 assert.equal(new TextDecoder().decode(result.bytes),'%PDF-first');assert.equal(result.files,undefined);assert.equal(f.sent.length,1);
 assert.deepEqual(JSON.parse(JSON.stringify((f.sent[0] as any).input)),{school:record.schoolName,first_name:record.firstName,last_name:record.lastName,birth_month:2,birth_day:14,birth_year:2005});
});

test('transcript request accepts a host returning only one explicit transcript',async()=>{
 const f=fixture();const pending=f.adapter.requestTranscript(record);await new Promise(resolve=>setImmediate(resolve));
 f.receive({...complete('%PDF-only',1),kind:'transcript'});f.receive({request_id:id,status:'pdf_chunk',chunk_index:0,data:btoa('%PDF-only')});
 assert.equal((await pending).kind,'transcript');
});

for(const scenario of ['missing_kind','duplicate_kind','hash','missing_chunk','disconnect'])test(`transcript request rejects ${scenario} without falling back to enrollment or resending`,async()=>{
 const f=fixture();const pending=f.adapter.requestTranscript(record);const rejected=assert.rejects(pending);
 await new Promise(resolve=>setImmediate(resolve));const meta=pairMetadata();
 if(scenario==='missing_kind')meta.files[0].kind='unknown';
 if(scenario==='duplicate_kind')meta.files[1].kind='transcript';
 if(scenario==='hash')meta.files[0].sha256='0'.repeat(64);
 f.receive(meta);
 if(scenario==='hash'){f.receive(piece(0,0,'%PDF-'));f.receive(piece(0,1,'first'));}
 if(scenario==='missing_chunk'){f.receive(piece(0,0,'%PDF-'));f.disconnect();}
 if(scenario==='disconnect')f.disconnect();
 await rejected;assert.equal(f.sent.length,1);
});

test('host disconnect after the last transcript chunk does not race the pending SHA-256 validation',async()=>{
 let finishHash!:(hash:ArrayBuffer)=>void;
 const f=fixture(()=>new Promise<ArrayBuffer>(resolve=>{finishHash=resolve;}));
 const pending=f.adapter.requestTranscript(record);
 // Attach a rejection handler before deliberately closing the host port.
 const observed=pending.then((result:any)=>({result}), (error:Error)=>({error}));
 await new Promise(resolve=>setImmediate(resolve));
 f.receive({...complete('%PDF-only',1),kind:'transcript'});
 f.receive({request_id:id,status:'pdf_chunk',chunk_index:0,data:btoa('%PDF-only')});
 f.disconnect();
 finishHash(await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode('%PDF-only')));
 const outcome=await observed;assert(!('error' in outcome),'all chunks were received; finish integrity validation despite host closing');
 assert.equal(outcome.result.kind,'transcript');assert.equal(f.sent.length,1);
});

test('a disconnect after the final chunk still rejects a PDF with the wrong hash',async()=>{
 let finishHash!:(hash:ArrayBuffer)=>void;
 const f=fixture(()=>new Promise<ArrayBuffer>(resolve=>{finishHash=resolve;}));const pending=f.adapter.requestTranscript(record);
 const rejected=assert.rejects(pending,(error:any)=>error.documentReason==='native_integrity');
 await new Promise(resolve=>setImmediate(resolve));f.receive({...complete('%PDF-only',1),kind:'transcript'});
 f.receive({request_id:id,status:'pdf_chunk',chunk_index:0,data:btoa('%PDF-only')});f.disconnect();finishHash(new Uint8Array(32).buffer);
 await rejected;assert.equal(f.sent.length,1);
});
