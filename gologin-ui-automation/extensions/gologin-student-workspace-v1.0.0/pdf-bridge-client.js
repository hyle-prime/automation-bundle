// Sole implementation of the public PDF black-box contract. No PDF parsing.
const HOST = 'com.local.document_bridge';
const LIMIT = 256 * 1024 * 1024;
function failure(code) { return new Error(code); }
function fileName(value) {
  const safe = typeof value === 'string' ? value.replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').replace(/[. ]+$/g,'').slice(0,180) : '';
  return safe ? (/\.pdf$/i.test(safe) ? safe : `${safe}.pdf`) : `document-${Date.now()}.pdf`;
}
const KINDS=['transcript','enrollment_verification'];
const PAGES=[4,1];
function validCount(value){return Number.isInteger(value) && value>0 && value<=65536;}
function validBase64(data){return typeof data==='string' && data.length>0 && data.length%4===0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data);}

export class PdfPairAssembler {
  constructor(requestId){
    this.id=requestId;this.complete=null;this.states=KINDS.map(()=>({parts:new Map(),count:null,size:0,metadata:null}));
    this.sealed=false;this.released=false;
  }
  accept(message){
    if(!message || message.request_id!==this.id)throw failure('PDF_REQUEST_ID_MISMATCH');
    if(this.sealed || this.released)throw failure('PDF_PROTOCOL_ERROR');
    const type=message.type || message.status || message.action;
    if(type==='error' || message.error || message.ok===false)throw failure('PDF_HOST_ERROR');
    if(type==='processing')return;
    if(type==='complete'){
      if(this.complete)throw failure('PDF_DUPLICATE_COMPLETE');
      if(!Array.isArray(message.files) || message.files.length!==2)throw failure('PDF_PAIR_REQUIRED');
      const seen=new Set();
      for(const meta of message.files){
        const index=meta?.file_index;
        if(!Number.isInteger(index) || ![0,1].includes(index) || seen.has(index) || meta.kind!==KINDS[index])throw failure('PDF_FILE_INDEX_INVALID');
        seen.add(index);
        if(meta.request_id!==undefined && meta.request_id!==this.id)throw failure('PDF_REQUEST_ID_MISMATCH');
        if(!validCount(meta.chunk_count))throw failure('PDF_CHUNK_COUNT_INVALID');
        if(!Number.isSafeInteger(meta.byte_count) || meta.byte_count<1 || meta.byte_count>LIMIT)throw failure('PDF_SIZE_INVALID');
        if(typeof meta.sha256!=='string' || !/^[a-fA-F0-9]{64}$/.test(meta.sha256))throw failure('PDF_HASH_INVALID');
        if(meta.pages!==PAGES[index])throw failure('PDF_PAGE_COUNT_MISMATCH');
        const contentType=meta.content_type ?? meta.contentType ?? 'application/pdf';
        if(contentType!=='application/pdf')throw failure('PDF_CONTENT_TYPE_INVALID');
        const rawName=meta.filename ?? meta.file_name ?? meta.fileName;
        if(typeof rawName!=='string' || !rawName.trim())throw failure('PDF_FILENAME_INVALID');
        const state=this.states[index];
        if(state.count!==null && state.count!==meta.chunk_count)throw failure('PDF_CHUNK_COUNT_MISMATCH');
        state.count=meta.chunk_count;
        if([...state.parts.keys()].some(key=>key>=state.count))throw failure('PDF_CHUNK_INDEX_INVALID');
        if(state.size>meta.byte_count)throw failure('PDF_SIZE_MISMATCH');
        // Whitelist metadata; never retain host-provided fields or student data.
        state.metadata={kind:KINDS[index],file_index:index,filename:fileName(rawName),contentType,pages:meta.pages,
          sha256:meta.sha256.toLowerCase(),byte_count:meta.byte_count,chunk_count:meta.chunk_count};
      }
      if(this.states[0].metadata.filename.toLowerCase()===this.states[1].metadata.filename.toLowerCase())throw failure('PDF_FILENAME_COLLISION');
      this.complete=true;
    }else if(type==='pdf_chunk'){
      const {file_index:fileIndex,chunk_index:index,chunk_count:count,data}=message;
      if(!Number.isInteger(fileIndex) || ![0,1].includes(fileIndex))throw failure('PDF_FILE_INDEX_INVALID');
      if(!validCount(count))throw failure('PDF_CHUNK_COUNT_INVALID');
      if(!Number.isInteger(index) || index<0 || index>=count)throw failure('PDF_CHUNK_INDEX_INVALID');
      const state=this.states[fileIndex];
      if(state.count!==null && state.count!==count)throw failure('PDF_CHUNK_COUNT_MISMATCH');
      if(state.parts.has(index))throw failure('PDF_DUPLICATE_CHUNK');
      if(!validBase64(data))throw failure('PDF_BASE64_INVALID');
      let binary;try{binary=atob(data);}catch{throw failure('PDF_BASE64_INVALID');}
      const bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
      state.size+=bytes.length;
      if(state.size>LIMIT)throw failure('PDF_TOO_LARGE');
      if(state.metadata && state.size>state.metadata.byte_count)throw failure('PDF_SIZE_MISMATCH');
      state.count=count;state.parts.set(index,bytes);
    }else throw failure('PDF_PROTOCOL_ERROR');
  }
  get ready(){return !!this.complete && this.states.every(state=>state.metadata && state.parts.size===state.count);}
  async finish(){
    if(!this.ready)throw failure('PDF_MISSING_FILE_OR_CHUNK');
    this.sealed=true;
    try{
      const files=[];
      for(const state of this.states){
        const metadata=state.metadata;
        if(state.size!==metadata.byte_count)throw failure('PDF_SIZE_MISMATCH');
        const bytes=new Uint8Array(state.size);let offset=0;
        for(let i=0;i<state.count;i++){
          const chunk=state.parts.get(i);if(!chunk)throw failure('PDF_MISSING_FILE_OR_CHUNK');
          bytes.set(chunk,offset);offset+=chunk.length;
        }
        const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
        if(this.released)throw failure('PDF_DISCONNECTED');
        if(sha256!==metadata.sha256)throw failure('PDF_HASH_MISMATCH');
        files.push({...metadata,request_id:this.id,bytes,blob:new Blob([bytes],{type:'application/pdf'})});
      }
      return {request_id:this.id,createdAt:new Date().toISOString(),files,transcript:files[0],enrollmentVerification:files[1]};
    }finally{this.clear();}
  }
  clear(){this.released=true;this.complete=null;for(const state of this.states){state.parts.clear();state.metadata=null;state.size=0;state.count=null;}}
}

export class DocumentBridgeClient {
  constructor(runtime=chrome.runtime,timeout=180000){this.runtime=runtime;this.timeout=timeout;this.active=false;}
  requestPdfs(input,request_id=crypto.randomUUID()){return this.receive(input,request_id,false);}
  requestPdf(input,request_id=crypto.randomUUID()){return this.receive(input,request_id,true);}
  receive(input,request_id,legacy){
    if(this.active)return Promise.reject(failure('PDF_BUSY'));
    this.active=true;
    return new Promise((resolve,reject)=>{
      let port,settled=false,finishing=false,received=false,assembler=null;
      const cleanup=()=>{assembler?.clear();assembler=null;};
      const done=(error,result)=>{
        if(settled)return;settled=true;clearTimeout(timer);this.active=false;cleanup();
        if(port){try{port.disconnect();}catch{}port=null;}
        if(error)reject(error);else resolve(result);
      };
      const timer=setTimeout(()=>done(failure(received?'PDF_MISSING_FILE_OR_CHUNK':'PDF_TIMEOUT')),this.timeout);
      try{
        // JSON snapshot ensures later UI mutations cannot change this input.
        const snapshot=JSON.parse(JSON.stringify(input));
        if(!legacy)assembler=new PdfPairAssembler(request_id);
        port=this.runtime.connectNative(HOST);
        port.onMessage.addListener(message=>{
          if(settled)return;
          try{
            received=true;
            if(!message || message.request_id!==request_id)throw failure('PDF_REQUEST_ID_MISMATCH');
            const type=message.type || message.status || message.action;
            if(type==='error' || message.error || message.ok===false)throw failure('PDF_HOST_ERROR');
            if(!assembler){
              if(type==='processing')return;
              assembler=Array.isArray(message.files) || message.file_index!==undefined ? new PdfPairAssembler(request_id) : new PdfAssembler(request_id);
            }
            if(finishing)throw failure('PDF_PROTOCOL_ERROR');
            assembler.accept(message);
            if(assembler.ready){
              finishing=true;
              assembler.finish().then(result=>{
                if(legacy && result.files)done(null,{...result.transcript,fileName:result.transcript.filename,createdAt:result.createdAt});
                else done(null,result);
              },error=>done(error));
            }
          }catch(error){done(error);}
        });
        port.onDisconnect.addListener(()=>{
          void this.runtime.lastError;
          // Even a disconnect during SHA verification rejects the entire pair.
          if(!settled)done(failure(received?'PDF_DISCONNECTED':'PDF_BRIDGE_UNAUTHORIZED'));
        });
        // The black-box action remains request_pdf; response is now multi-file.
        port.postMessage({action:'request_pdf',request_id,input:snapshot});
      }catch{done(failure('PDF_BRIDGE_UNAUTHORIZED'));}
    });
  }
}
export class PdfAssembler {
  constructor(requestId) { this.id=requestId; this.parts=new Map(); this.complete=null; this.bytes=0; }
  accept(message) {
    if (!message || message.request_id !== this.id) throw failure('PDF_REQUEST_ID_MISMATCH');
    const type = message.type || message.status || message.action;
    if (type === 'error' || message.error || message.ok === false) throw failure('PDF_BRIDGE_UNAUTHORIZED');
    if (type === 'processing') return;
    if (type === 'complete') {
      if (this.complete || !Number.isInteger(message.chunk_count) || message.chunk_count < 1 || message.chunk_count > 65536) throw failure('PDF_CHUNK_COUNT_INVALID');
      if (message.sha256 !== undefined && !/^[a-fA-F0-9]{64}$/.test(message.sha256)) throw failure('PDF_HASH_INVALID');
      if (message.size !== undefined && (!Number.isInteger(message.size) || message.size < 1 || message.size > LIMIT)) throw failure('PDF_SIZE_INVALID');
      this.complete = message;
      if ([...this.parts.keys()].some(index => index >= message.chunk_count)) throw failure('PDF_CHUNK_INDEX_INVALID');
    } else if (type === 'pdf_chunk') {
      const {chunk_index:index,data} = message;
      if (!Number.isInteger(index) || index < 0 || index >= 65536 || (this.complete && index >= this.complete.chunk_count)) throw failure('PDF_CHUNK_INDEX_INVALID');
      if (this.parts.has(index)) throw failure('PDF_DUPLICATE_CHUNK');
      if (typeof data !== 'string' || !data.length || data.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) throw failure('PDF_BASE64_INVALID');
      let binary;
      try { binary=atob(data); } catch { throw failure('PDF_BASE64_INVALID'); }
      const bytes=Uint8Array.from(binary, c=>c.charCodeAt(0));
      this.bytes+=bytes.length;
      if (this.bytes > LIMIT) throw failure('PDF_TOO_LARGE');
      this.parts.set(index,bytes);
    } else throw failure('PDF_PROTOCOL_ERROR');
  }
  get ready() { return !!this.complete && this.parts.size === this.complete.chunk_count; }
  async finish() {
    if (!this.ready) throw failure('PDF_MISSING_CHUNK');
    const bytes=new Uint8Array(this.bytes); let offset=0;
    for (let i=0;i<this.complete.chunk_count;i++) {
      const chunk=this.parts.get(i);
      if (!chunk) throw failure('PDF_MISSING_CHUNK');
      bytes.set(chunk,offset); offset+=chunk.length;
    }
    if (this.complete.size !== undefined && this.complete.size !== bytes.length) throw failure('PDF_SIZE_MISMATCH');
    const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
    if (this.complete.sha256 && this.complete.sha256.toLowerCase() !== sha256) throw failure('PDF_HASH_MISMATCH');
    const result={fileName:fileName(this.complete.file_name || this.complete.fileName || this.complete.filename),blob:new Blob([bytes],{type:'application/pdf'}),sha256,createdAt:new Date().toISOString()};
    this.clear(); return result;
  }
  clear() { this.parts.clear(); this.complete=null; this.bytes=0; }
}
export class PdfBridgeClient {
  constructor(runtime = chrome.runtime, timeout = 180000) { this.runtime=runtime; this.timeout=timeout; this.active=false; }
  request(input, request_id = crypto.randomUUID()) {
    if (this.active) return Promise.reject(failure('PDF_BUSY'));
    this.active=true;
    return new Promise((resolve,reject) => {
      let port,settled=false,finishing=false;
      const assembler=new PdfAssembler(request_id);
      const done=(error,result) => {
        if (settled) return; settled=true; clearTimeout(timer); this.active=false;
        assembler.clear(); if (port) port.disconnect();
        if (error) reject(error); else resolve(result);
      };
      const timer=setTimeout(()=>done(failure(assembler.complete ? 'PDF_MISSING_CHUNK' : 'PDF_TIMEOUT')),this.timeout);
      try {
        port=this.runtime.connectNative(HOST);
        port.onMessage.addListener(message=>{
          if (settled) return;
          try {
            // Even while hashing, a duplicate or foreign message invalidates the result.
            assembler.accept(message);
            if (assembler.ready && !finishing) {
              finishing=true;
              assembler.finish().then(result=>done(null,result),error=>done(error));
            }
          } catch(error) { done(error); }
        });
        port.onDisconnect.addListener(()=>{
          void this.runtime.lastError;
          if (!settled && !finishing) done(failure('PDF_BRIDGE_UNAUTHORIZED'));
        });
        port.postMessage({action:'request_pdf',request_id,input});
      } catch { done(failure('PDF_BRIDGE_UNAUTHORIZED')); }
    });
  }
}
