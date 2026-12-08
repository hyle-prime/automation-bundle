// User-invoked opaque File transport. No PDF parsing or native-host access.
const CHANNEL='student-workspace-file-v1';
const CHUNK_BYTES=192*1024;

export function installPageAttachment(config) {
  // This packaged function runs in the isolated world of the selected main frame.
  // It inspects a file input only after the user chooses it, never website text.
  const key='__studentWorkspaceAttachmentV1';
  globalThis[key]?.dispose();
  const metadata=config.files || [config];
  if(!Array.isArray(metadata) || metadata.length<1 || metadata.length>2)return {ok:false,error:'ATTACH_INVALID_FILE'};
  const host=document.createElement('div');
  host.id='gologin-student-file-helper';
  // Keep the helper independent of website CSS and stacking contexts. A manual
  // popover joins the top layer without making the rest of the page modal.
  const styles={all:'initial',display:'block',position:'fixed',inset:'auto 18px 18px auto',margin:'0',padding:'0',border:'0',zIndex:'2147483647',width:'310px',maxWidth:'calc(100vw - 36px)',maxHeight:'calc(100vh - 36px)',overflow:'auto',background:'transparent',visibility:'visible',opacity:'1',pointerEvents:'auto',transform:'none',colorScheme:'light'};
  for(const [key,value] of Object.entries(styles))host.style.setProperty(key.replace(/[A-Z]/g,letter=>'-'+letter.toLowerCase()),value,'important');
  const shadow=host.attachShadow({mode:'open'});
  const style=document.createElement('style');
  style.textContent=':host{all:initial}*{box-sizing:border-box}.box{font:13px/1.5 Segoe UI,Arial,sans-serif;color:#183d3b;background:white;border:2px solid #087666;border-radius:12px;padding:15px;box-shadow:0 8px 32px #0003}.head{display:flex;justify-content:space-between;gap:10px;font-weight:700}.close{border:0;background:transparent;font-size:20px;cursor:pointer}.file{margin:12px 0;padding:12px;background:#eaf5f1;border:1px dashed #087666;border-radius:7px;overflow-wrap:anywhere;cursor:grab}.file[aria-disabled=true]{cursor:wait}button{font:inherit;border:1px solid #bad0cb;border-radius:6px;padding:7px 10px;background:#087666;color:white;cursor:pointer}button:disabled{opacity:.45;cursor:wait}button:focus-visible,.file:focus-visible{outline:3px solid #1879c0;outline-offset:3px}.small{font-size:11px;color:#526d67;margin:10px 0 0}.status{margin:8px 0;color:#245c51}.bad{color:#a52c22}';
  const box=document.createElement('section');box.className='box';box.setAttribute('aria-label','PDF từ GoLogin Student Workspace');
  const head=document.createElement('div');head.className='head';
  const title=document.createElement('span');title.textContent='Gắn PDF vào trang này';
  const close=document.createElement('button');close.className='close';close.textContent='×';close.setAttribute('aria-label','Đóng thẻ PDF');
  const card=document.createElement('div');card.className='file';card.tabIndex=0;card.style.whiteSpace='pre-line';card.textContent=metadata.map(file=>file.fileName).join('\n');card.setAttribute('aria-disabled','true');
  const status=document.createElement('p');status.className='status';status.setAttribute('role','status');status.textContent='Đang chuyển file từ extension…';
  const choose=document.createElement('button');choose.textContent='Chọn ô tải lên';choose.disabled=true;
  const hint=document.createElement('p');hint.className='small';hint.textContent='Bấm Chọn ô tải lên rồi bấm ô chọn tệp hoặc nhãn của ô đó. Trang có thể tự tải file lên khi nhận. Nếu trang chỉ nhận kéo thả, dùng Lưu & mở thư mục ở thanh bên để kéo file thật. Esc để hủy; thẻ tự đóng sau 2 phút. Chỉ hỗ trợ khung chính.';
  head.append(title,close);box.append(head,card,status,choose,hint);shadow.append(style,box);document.documentElement.append(host);
  if(typeof host.showPopover==='function'){
    try{host.setAttribute('popover','manual');host.showPopover();}catch{host.removeAttribute('popover');}
  }
  let files=[],choosing=false,disposed=false,finished=false;
  const states=metadata.map(()=>({parts:[],received:0,next:0,lastChunk:null}));
  const timer=setTimeout(dispose,120000);
  function say(message,bad=false){status.textContent=message;status.classList.toggle('bad',bad);}
  function dispose(){
    if(disposed)return;disposed=true;clearTimeout(timer);files=[];
    for(const state of states){state.parts=[];state.lastChunk=null;}
    document.removeEventListener('click',pick,true);document.removeEventListener('keydown',keyDown,true);
    window.removeEventListener('pagehide',dispose);
    chrome.runtime.onMessage.removeListener(receive);host.remove();
    if(globalThis[key]?.dispose===dispose)delete globalThis[key];
  }
  function keyDown(event){if(event.isTrusted && event.key==='Escape'){event.preventDefault();event.stopPropagation();dispose();}}
  function targetInput(event){
    for(const item of event.composedPath()){
      if(!(item instanceof Element))continue;
      if(item instanceof HTMLInputElement && item.type==='file')return item;
      const label=item.closest('label');
      if(label?.control instanceof HTMLInputElement && label.control.type==='file')return label.control;
      // Inspect only a small container actually clicked by the user; never pick
      // a global first/nth input or read labels/form values from elsewhere.
      let parent=item;
      for(let depth=0;depth<3 && parent && parent!==document.body && parent!==document.documentElement;depth++,parent=parent.parentElement){
        const inputs=parent.querySelectorAll('input[type="file"]');
        if(inputs.length===1)return inputs[0];
        if(inputs.length>1)break;
      }
    }
    return null;
  }
  function pick(event){
    if(!event.isTrusted || !choosing || !files.length || event.composedPath().includes(host))return;
    const input=targetInput(event);
    if(!input){say('Chưa xác định được ô file. Bấm đúng ô chọn tệp hoặc nhãn của nó.',true);return;}
    event.preventDefault();event.stopImmediatePropagation();
    if(input.disabled || !input.isConnected || input.webkitdirectory){say('Ô này không nhận file PDF. Hãy chọn ô khác.',true);return;}
    if(input.files?.length){say('Ô này đã có file. Hãy bỏ file cũ trên trang trước; extension không ghi đè.',true);return;}
    if(files.length>1 && !input.multiple){say('Ô này chỉ nhận 1 file. Chọn ô cho phép nhiều file hoặc quay lại thanh bên để chọn từng PDF.',true);return;}
    const accepted=input.accept.toLowerCase().split(',').map(s=>s.trim()).filter(Boolean);
    if(accepted.length && !accepted.some(v=>['.pdf','application/pdf','application/*','*/*'].includes(v))){say('Ô đã chọn không chấp nhận PDF. Hãy chọn ô khác.',true);return;}
    try{
      const transfer=new DataTransfer();for(const file of files)transfer.items.add(file);input.files=transfer.files;
      if(input.files.length!==files.length || files.some((file,index)=>input.files[index].name!==file.name || input.files[index].size!==file.size)){
        input.value='';throw new Error();
      }
      const count=files.length;
      choosing=false;choose.disabled=true;card.draggable=false;files=[];
      input.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      input.dispatchEvent(new Event('change',{bubbles:true,composed:true}));
      say(`Đã gắn ${count} file vào ô chọn tệp trong một lần. Kiểm tra trạng thái trên trang để tiếp tục.`);
      card.setAttribute('aria-disabled','true');
    }catch{say('Trang không nhận thao tác gắn file. Dùng Tải xuống rồi chọn file bằng hộp thoại của trang.',true);}
  }
  function visible(){
    const rect=host.getBoundingClientRect(),style=getComputedStyle(host);
    return host.isConnected && rect.width>0 && rect.height>0 && rect.bottom>0 && rect.top<innerHeight && rect.right>0 && rect.left<innerWidth && style.display!=='none' && style.visibility!=='hidden' && style.opacity!=='0';
  }
  function deliver(message){
    if(disposed || !host.isConnected)return {ok:false,error:'ATTACH_HELPER_REMOVED'};
    if(message?.channel!=='student-workspace-file-v1' || message.transferId!==config.transferId)return {ok:false,error:'ATTACH_PROTOCOL_ERROR'};
    try{
      if(message.kind==='cancel'){dispose();return {ok:true};}
      if(!visible())throw new Error('ATTACH_HELPER_HIDDEN');
      if(message.kind==='ping')return {ok:true,next:states[0].next};
      if(message.kind==='chunk'){
        const fileIndex=message.file_index ?? (metadata.length===1?0:-1);
        if(!Number.isInteger(fileIndex) || !states[fileIndex])throw new Error('ATTACH_CHUNK_REJECTED');
        const state=states[fileIndex],meta=metadata[fileIndex];
        // Lost acknowledgements may be retried by the pinned-script fallback.
        // Accept only an exact replay of the immediately preceding chunk.
        if(!finished && message.index===state.next-1 && message.data===state.lastChunk)return {ok:true,next:state.next};
        if(finished || message.index!==state.next || typeof message.data!=='string' || message.data.length>262144 || state.next>=meta.chunkCount)throw new Error('ATTACH_CHUNK_REJECTED');
        const binary=atob(message.data),bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
        state.received+=bytes.length;if(state.received>meta.size)throw new Error('ATTACH_SIZE_MISMATCH');
        state.parts.push(bytes);state.lastChunk=message.data;state.next++;return {ok:true,next:state.next};
      }
      if(message.kind==='finish'){
        if(finished)return {ok:true};
        if(states.some((state,index)=>state.received!==metadata[index].size || state.next!==metadata[index].chunkCount))throw new Error('ATTACH_SIZE_MISMATCH');
        files=states.map((state,index)=>new File(state.parts,metadata[index].fileName,{type:'application/pdf',lastModified:metadata[index].lastModified}));
        for(const state of states){state.parts=[];state.lastChunk=null;}finished=true;
        card.draggable=false;card.style.cursor='default';card.setAttribute('aria-disabled','false');choose.disabled=false;
        say(`Đã nhận đủ ${files.length} file. Bấm Chọn ô tải lên rồi chọn ${files.length>1?'ô cho phép tải nhiều file':'ô tải file'} trên trang.`);
        return {ok:true,fileCount:files.length};
      }
      throw new Error('ATTACH_PROTOCOL_ERROR');
    }catch(error){
      const code=/^ATTACH_[A-Z_]+$/.test(error.message)?error.message:'ATTACH_CHUNK_REJECTED';
      dispose();return {ok:false,error:code};
    }
  }
  function receive(message,sender,reply){
    if(sender.id!==chrome.runtime.id || message?.channel!=='student-workspace-file-v1' || message.transferId!==config.transferId)return false;
    reply(deliver(message));return false;
  }
  function startChoosing(){choosing=true;say('Bây giờ bấm ô chọn tệp hoặc nhãn tải lên trên trang. Esc để hủy.');}
  choose.addEventListener('click',event=>{if(event.isTrusted && files.length)startChoosing();});
  card.addEventListener('keydown',event=>{if(event.isTrusted && event.key==='Enter' && files.length){event.preventDefault();startChoosing();}});
  close.addEventListener('click',dispose);document.addEventListener('click',pick,true);document.addEventListener('keydown',keyDown,true);
  window.addEventListener('pagehide',dispose);
  chrome.runtime.onMessage.addListener(receive);globalThis[key]={dispose,deliver};
  if(!visible()){dispose();return {ok:false,error:'ATTACH_HELPER_HIDDEN'};}
  return {ok:true};
}

export function deliverPageAttachment(message){
  // Same extension isolated world and exact document as installPageAttachment.
  // The website cannot invoke this registry from its main JavaScript world.
  const attachment=globalThis.__studentWorkspaceAttachmentV1;
  if(!attachment?.deliver)return {ok:false,error:'ATTACH_HELPER_REMOVED'};
  return attachment.deliver(message);
}

export function validAttachmentSelection(pdfs){
  if(!Array.isArray(pdfs) || pdfs.length<1 || pdfs.length>2)return false;
  if(pdfs.length===1)return !!pdfs[0];
  const [a,b]=pdfs;
  return !!(a && b && a.id && a.id!==b.id && a.request_id && a.request_id===b.request_id && a.recordId && a.recordId===b.recordId &&
    a.ownerId && a.ownerId===b.ownerId && new Set([a.kind,b.kind]).size===2 &&
    [a.kind,b.kind].every(kind=>['transcript','enrollment_verification'].includes(kind)));
}
export function placePdfOnPage(chromeApi,pdf,windowId){return placePdfsOnPage(chromeApi,[pdf],windowId);}
export async function placePdfsOnPage(chromeApi,pdfs,windowId){
  const tabs=await chromeApi.tabs.query({active:true,windowId});
  const tab=tabs[0];
  if(!tab || !/^https?:\/\//i.test(tab.url || ''))throw new Error('ATTACH_WEBPAGE_REQUIRED');
  if(!validAttachmentSelection(pdfs))throw new Error('ATTACH_SELECTION_INVALID');
  if(pdfs.some(pdf=>!pdf?.blob || typeof pdf.blob.slice!=='function' || !Number.isSafeInteger(pdf.blob.size) || pdf.blob.size<1 || typeof pdf.fileName!=='string' || !pdf.fileName))throw new Error('ATTACH_INVALID_FILE');
  const transferId=crypto.randomUUID();
  const files=pdfs.map(pdf=>({fileName:pdf.fileName,size:pdf.blob.size,chunkCount:Math.ceil(pdf.blob.size/CHUNK_BYTES),lastModified:Date.parse(pdf.createdAt) || Date.now()}));
  const config={transferId,files,...(files.length===1?files[0]:{})};
  let results;
  try{results=await chromeApi.scripting.executeScript({target:{tabId:tab.id},func:installPageAttachment,args:[config]});}
  catch{throw new Error('ATTACH_PERMISSION_REQUIRED');}
  const result=results.find(r=>r.frameId===0);
  if(result?.result?.ok!==true)throw new Error(result?.result?.error==='ATTACH_HELPER_HIDDEN'?'ATTACH_HELPER_HIDDEN':'ATTACH_INIT_FAILED');
  if(!result.documentId)throw new Error('ATTACH_DOCUMENT_ID_UNAVAILABLE');
  let transport='message';
  try{
    // Pin every chunk to this exact document. Never deliver bytes after navigation.
    const send=async message=>{
      const envelope={channel:CHANNEL,transferId,...message};
      let response;
      if(transport==='message'){
        try{response=await chromeApi.tabs.sendMessage(tab.id,envelope,{documentId:result.documentId});}catch{}
        if(!response)transport='script';
      }
      if(transport==='script'){
        let replies;
        try{replies=await chromeApi.scripting.executeScript({target:{tabId:tab.id,documentIds:[result.documentId]},func:deliverPageAttachment,args:[envelope]});}
        catch{throw new Error('ATTACH_PAGE_CHANGED');}
        response=replies.find(r=>r.documentId===result.documentId)?.result;
      }
      if(!response?.ok){
        const safeCodes=['ATTACH_HELPER_HIDDEN','ATTACH_HELPER_REMOVED','ATTACH_CHUNK_REJECTED','ATTACH_SIZE_MISMATCH','ATTACH_PROTOCOL_ERROR'];
        throw new Error(safeCodes.includes(response?.error)?response.error:'ATTACH_TRANSFER_ERROR');
      }
    };
    try{
      await send({kind:'ping'});
      for(const [file_index,pdf] of pdfs.entries())for(let offset=0,index=0;offset<pdf.blob.size;offset+=CHUNK_BYTES,index++){
        const bytes=new Uint8Array(await pdf.blob.slice(offset,offset+CHUNK_BYTES).arrayBuffer());
        let binary='';for(let start=0;start<bytes.length;start+=8192)binary+=String.fromCharCode(...bytes.subarray(start,start+8192));
        await send({kind:'chunk',file_index,index,data:btoa(binary)});
      }
      await send({kind:'finish'});
    }catch(error){try{await send({kind:'cancel'});}catch{}throw error;}
    return {tabId:tab.id,host:new URL(tab.url).host,fileCount:pdfs.length};
  }catch(error){
    if(/^ATTACH_[A-Z_]+$/.test(error.message))throw error;
    throw new Error('ATTACH_FILE_READ_FAILED');
  }
}
