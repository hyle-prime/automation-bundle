import test from 'node:test';
import assert from 'node:assert/strict';
import {DocumentBridgeClient,PdfPairAssembler} from '../pdf-bridge-client.js';
import {latestPdfFiles,supportsPdfPair,generationFeedback} from '../core.js';
const id='00ab624d-8b47-49ce-a9c3-dd07365ef75d';
// Arbitrary opaque bytes, not PDF files or a document generator.
const payloads=[new Uint8Array([0,17,55,255,9,1,3]),new Uint8Array([81,99,43,0,22])];
const hex=async bytes=>Buffer.from(await crypto.subtle.digest('SHA-256',bytes)).toString('hex');
const kinds=['transcript','enrollment_verification'];
async function messages(){
  const files=await Promise.all(payloads.map(async(bytes,index)=>({file_index:index,kind:kinds[index],filename:`fixture-${index}.pdf`,content_type:'application/pdf',pages:[4,1][index],sha256:await hex(bytes),byte_count:bytes.length,chunk_count:2})));
  const complete={status:'complete',request_id:id,files};
  const chunks=payloads.map((bytes,file_index)=>[bytes.slice(0,2),bytes.slice(2)].map((part,chunk_index)=>({type:'pdf_chunk',request_id:id,file_index,chunk_index,chunk_count:2,data:Buffer.from(part).toString('base64')})));
  return {complete,chunks};
}
function event(){const listeners=[];return {addListener:fn=>listeners.push(fn),emit:m=>listeners.forEach(fn=>fn(m))};}
function runtime(handle){return {ports:[],connectNative(name){const port={onMessage:event(),onDisconnect:event(),closed:false,postMessage:request=>queueMicrotask(()=>handle(port,request)),disconnect(){if(!this.closed){this.closed=true;this.onDisconnect.emit();}}};this.ports.push({name,port});return port;}};}
function send(port,request,values){for(const value of values)port.onMessage.emit({...value,request_id:request.request_id});}
test('independent maps reassemble interleaved and out-of-order pair with exact bytes',async()=>{
  const {complete,chunks}=await messages();const assembler=new PdfPairAssembler(id);
  for(const m of [chunks[1][1],chunks[0][0],complete,chunks[1][0],chunks[0][1]])assembler.accept(m);
  const result=await assembler.finish();
  assert.equal(result.files.length,2);assert.equal(result.transcript,result.files[0]);assert.equal(result.enrollmentVerification,result.files[1]);
  for(let i=0;i<2;i++){
    const file=result.files[i];assert.equal(file.request_id,id);assert.equal(file.kind,kinds[i]);assert.equal(file.pages,[4,1][i]);
    assert.deepEqual(file.bytes,payloads[i]);assert.deepEqual(new Uint8Array(await file.blob.arrayBuffer()),payloads[i]);assert.equal(file.sha256,await hex(payloads[i]));
  }
  assert.ok(assembler.states.every(s=>s.parts.size===0 && !s.metadata));
});
test('pair validates independent byte counts and SHA; rejects entire result on either file',async()=>{
  for(let index=0;index<2;index++)for(const property of ['byte_count','sha256']){
    const {complete,chunks}=await messages();complete.files[index][property]=property==='byte_count'?payloads[index].length+1:'0'.repeat(64);
    const a=new PdfPairAssembler(id);a.accept(complete);for(const m of chunks.flat())a.accept(m);
    await assert.rejects(a.finish(),property==='byte_count'?/PDF_SIZE_MISMATCH/:/PDF_HASH_MISMATCH/);
    assert.ok(a.states.every(s=>s.parts.size===0));
  }
});
test('missing either file, missing chunk or single-file response never counts as a pair',async()=>{
  const {complete,chunks}=await messages();
  const a=new PdfPairAssembler(id);a.accept(complete);chunks[0].forEach(m=>a.accept(m));
  assert.equal(a.ready,false);await assert.rejects(a.finish(),/PDF_MISSING_FILE_OR_CHUNK/);
  assert.throws(()=>new PdfPairAssembler(id).accept({...complete,files:complete.files.slice(0,1)}),/PDF_PAIR_REQUIRED/);
  assert.throws(()=>new PdfPairAssembler(id).accept({...complete,files:undefined,chunk_count:2}),/PDF_PAIR_REQUIRED/);
});
test('duplicate chunk, wrong file/request/index/count and page counts fail closed',async()=>{
  const {complete,chunks}=await messages();
  const duplicate=new PdfPairAssembler(id);duplicate.accept(chunks[0][0]);assert.throws(()=>duplicate.accept(chunks[0][0]),/PDF_DUPLICATE_CHUNK/);
  const cases=[
    [{...chunks[0][0],file_index:2},'PDF_FILE_INDEX_INVALID'],
    [{...chunks[0][0],request_id:crypto.randomUUID()},'PDF_REQUEST_ID_MISMATCH'],
    [{...chunks[0][0],chunk_count:0},'PDF_CHUNK_COUNT_INVALID'],
    [{...chunks[0][0],chunk_index:2},'PDF_CHUNK_INDEX_INVALID'],
    [{...chunks[0][0],data:'@@=='},'PDF_BASE64_INVALID']
  ];
  for(const [message,code] of cases)assert.throws(()=>new PdfPairAssembler(id).accept(message),new RegExp(code));
  const count=new PdfPairAssembler(id);count.accept(complete);assert.throws(()=>count.accept({...chunks[0][0],chunk_count:3}),/PDF_CHUNK_COUNT_MISMATCH/);
  const early=new PdfPairAssembler(id);early.accept({...chunks[1][0],chunk_count:3});assert.throws(()=>early.accept(complete),/PDF_CHUNK_COUNT_MISMATCH/);
  for(let index=0;index<2;index++){
    const bad=structuredClone(complete);bad.files[index].pages=99;
    assert.throws(()=>new PdfPairAssembler(id).accept(bad),/PDF_PAGE_COUNT_MISMATCH/);
  }
});
test('missing checksums, size metadata, duplicate filenames/kinds and bad type rejected',async()=>{
  const {complete}=await messages();
  for(const [key,value,code] of [['sha256',undefined,'PDF_HASH_INVALID'],['byte_count',undefined,'PDF_SIZE_INVALID'],['kind','transcript','PDF_FILE_INDEX_INVALID'],['content_type','text/plain','PDF_CONTENT_TYPE_INVALID'],['filename','fixture-0.pdf','PDF_FILENAME_COLLISION']]){
    const bad=structuredClone(complete);bad.files[1][key]=value;assert.throws(()=>new PdfPairAssembler(id).accept(bad),new RegExp(code));
  }
  const bad=structuredClone(complete);bad.files[1].file_index=0;assert.throws(()=>new PdfPairAssembler(id).accept(bad),/PDF_FILE_INDEX_INVALID/);
});
test('swapped file payloads do not pass independent SHA verification',async()=>{
  const {complete,chunks}=await messages();
  // Equal sizes remove size as a signal; checksums still protect each file.
  complete.files[1].byte_count=payloads[0].length;
  const a=new PdfPairAssembler(id);a.accept(complete);
  chunks[0].forEach(m=>{a.accept(m);a.accept({...m,file_index:1});});
  await assert.rejects(a.finish(),/PDF_HASH_MISMATCH/);
});
test('client uses one request/input snapshot; old request_pdf action receives full pair',async()=>{
  const {complete,chunks}=await messages();let requestSent;
  const r=runtime((port,req)=>{requestSent=req;send(port,req,[complete,chunks[1][1],chunks[0][0],chunks[1][0],chunks[0][1]]);});
  const c=new DocumentBridgeClient(r,1000),input={school:'Fixture School',first_name:'Fixture'};
  const pending=c.requestPdfs(input,id);input.first_name='mutated';
  const result=await pending;
  assert.equal(requestSent.action,'request_pdf');assert.equal(requestSent.request_id,id);assert.equal(requestSent.input.first_name,'Fixture');
  assert.equal(r.ports[0].name,'com.local.document_bridge');assert.equal(result.files.length,2);assert.equal(r.ports[0].port.closed,true);
});
test('disconnect after one file or while hashing rejects whole pair without retry',async()=>{
  const {complete,chunks}=await messages();
  for(const duringHash of [false,true]){
    const r=runtime((port,req)=>{send(port,req,[complete,...chunks[0],...(duringHash?chunks[1]:[])]);port.disconnect();});
    await assert.rejects(new DocumentBridgeClient(r,1000).requestPdfs({},id),/PDF_DISCONNECTED/);
    assert.equal(r.ports.length,1);
  }
});
test('timeout, host errors, wrong request and busy reject without partial result',async()=>{
  const {complete,chunks}=await messages();
  const r=runtime((port,req)=>send(port,req,[complete,...chunks[0]]));const c=new DocumentBridgeClient(r,15);
  const pending=c.requestPdfs({},id);await assert.rejects(c.requestPdfs({}),/PDF_BUSY/);await assert.rejects(pending,/PDF_MISSING_FILE_OR_CHUNK/);
  await assert.rejects(new DocumentBridgeClient(runtime((port,req)=>send(port,req,[{status:'error'}])),1000).requestPdfs({},id),/PDF_HOST_ERROR/);
  await assert.rejects(new DocumentBridgeClient(runtime((port)=>port.onMessage.emit({...complete,request_id:'wrong'})),1000).requestPdfs({},id),/PDF_REQUEST_ID_MISMATCH/);
});
test('requestPdf compatibility accepts legacy single and validates pair before transcript return',async()=>{
  const {complete,chunks}=await messages();
  const paired=new DocumentBridgeClient(runtime((port,req)=>send(port,req,[complete,...chunks.flat()])),1000);
  assert.equal((await paired.requestPdf({},id)).kind,'transcript');
  const legacy=new DocumentBridgeClient(runtime((port,req)=>send(port,req,[{status:'complete',chunk_count:1,file_name:'old.pdf'},
    {type:'pdf_chunk',chunk_index:0,data:Buffer.from(payloads[0]).toString('base64')}])),1000);
  assert.equal((await legacy.requestPdf({},id)).fileName,'old.pdf');
  const broken=new DocumentBridgeClient(runtime((port,req)=>send(port,req,[complete,...chunks[0]])),15);
  await assert.rejects(broken.requestPdf({},id),/PDF_MISSING_FILE_OR_CHUNK/);
});
test('latest view shows full newest pair and preserves single-file legacy history',()=>{
  const rows=[{request_id:'new',recordId:'r',ownerId:'o',kind:kinds[0]},{request_id:'new',recordId:'r',ownerId:'o',kind:kinds[1]},{id:'old'}];
  assert.equal(latestPdfFiles(rows).length,2);assert.equal(latestPdfFiles([{id:'old'},...rows]).length,1);
  assert.equal(latestPdfFiles([]).length,0);
});
test('pair capability must come from worker, never inferred from updated UI or ready state',()=>{
  for(const value of [undefined,{}, {phase:'ready'}, {pdfProtocolVersion:1}, {pdfProtocolVersion:'2'}])assert.equal(supportsPdfPair(value),false);
  assert.equal(supportsPdfPair({phase:'ready',pdfProtocolVersion:2}),true);
});
test('generation feedback separates this request from saved legacy history and sanitizes errors',()=>{
  assert.match(generationFeedback({status:'running'}),/Đang nhận/);
  assert.match(generationFeedback({status:'success',fileCount:2}),/đã lưu đủ 2 PDF/);
  assert.equal(generationFeedback({status:'success',fileCount:1}),'');
  assert.match(generationFeedback({status:'error',error:'PDF_PAIR_REQUIRED'}),/PDF_PAIR_REQUIRED/);
  const safe=generationFeedback({status:'error',error:'fixture-sensitive-error'});
  assert.equal(safe.includes('fixture-sensitive-error'),false);assert.match(safe,/PDF_ERROR/);
});
