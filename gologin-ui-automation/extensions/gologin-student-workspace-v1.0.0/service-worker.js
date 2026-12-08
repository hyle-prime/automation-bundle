import {QueueClient} from './queue-client.js';
import {DocumentPdfBridge} from './extension_adapter.js';
import {savePdfPair,countPdfs,getOwnedPdf} from './db.js';
import {placePdfsOnPage} from './page-attachment.js';
import {canGenerate,canComplete,emailFor,pdfInput,focusWorkspace,checkedEmail} from './core.js';

const queue=new QueueClient(), viewers=new Set();
const state={workerEpoch:crypto.randomUUID(),pdfProtocolVersion:2,attachmentProtocolVersion:2,emailProtocolVersion:1,workerBuild:'source-sync-20261020-r5',sourceNotice:null,generation:null,phase:'booting',record:null,profileClientId:null,queueStatus:'Chưa kết nối',pdfStatus:'Chưa kiểm tra',pdfCount:0,error:null,pendingCompletion:false,revision:0};
let identity,initializing,working=false,placing=false,opening=Promise.resolve();
function snapshot() { return {...state,attachmentBusy:placing,extensionId:chrome.runtime.id}; }
function publish(patch={}) {
  Object.assign(state,patch,{revision:state.revision+1});
  for (const port of viewers) { try { port.postMessage({type:'state',state:snapshot()}); } catch { viewers.delete(port); } }
}
function errorCode(error,fallback) { return /^[A-Z_]+$/.test(error?.message) ? error.message : fallback; }
async function identities() {
  if (identity) return identity;
  await chrome.storage.local.setAccessLevel?.({accessLevel:'TRUSTED_CONTEXTS'});
  const local=await chrome.storage.local.get(['profile_client_id']);
  let profile_client_id=local.profile_client_id;
  if (!profile_client_id) { profile_client_id=crypto.randomUUID(); await chrome.storage.local.set({profile_client_id}); }
  let session_id;
  if (chrome.storage.session) {
    const session=await chrome.storage.session.get(['session_id']); session_id=session.session_id;
    if (!session_id) { session_id=crypto.randomUUID(); await chrome.storage.session.set({session_id}); }
  } else {
    // MV3 Chromium 102+: storage.session is present. Native port keeps this worker
    // alive on older builds; a restart conservatively creates a fresh session.
    session_id=crypto.randomUUID();
  }
  identity={profile_client_id,session_id}; state.profileClientId=profile_client_id; return identity;
}
async function collisionRecovery() {
  publish({phase:'identity_collision',record:null,pdfCount:0,error:'IDENTITY_COLLISION'});
  // A single re-key for this browser session, including service worker restarts.
  const session=chrome.storage.session ? await chrome.storage.session.get('identity_reset_used') : {};
  const local=await chrome.storage.local.get('identity_reset_session');
  if (session.identity_reset_used || local.identity_reset_session === identity.session_id) throw new Error('IDENTITY_COLLISION');
  const profile_client_id=crypto.randomUUID();
  await chrome.storage.local.set({profile_client_id,identity_reset_session:identity.session_id});
  if (chrome.storage.session) await chrome.storage.session.set({identity_reset_used:true});
  identity={...identity,profile_client_id};
  publish({profileClientId:profile_client_id});
}
async function applyRecord(response) {
  // No previous record fields are persisted anywhere. Drop in-memory reference first.
  const previous=state.record;
  state.record=null; state.pdfCount=0;state.generation=null;
  const record=response.record;
  if (response.status !== 'empty' && response.status !== 'ready') throw new Error('QUEUE_PROTOCOL_ERROR');
  if (record) {
    for (const key of ['school','first_name','last_name','birth_month','birth_day','birth_year']) {
      if (typeof record[key] !== 'string' || !record[key] || record[key].length>500) throw new Error('QUEUE_PROTOCOL_ERROR');
    }
    if (!/^STU-\d+$/.test(record.record_id) || typeof record.assignment_token !== 'string') throw new Error('QUEUE_PROTOCOL_ERROR');
    const email=previous?.record_id===record.record_id && previous.assignment_token===record.assignment_token?checkedEmail(previous.email):emailFor(record); pdfInput(record,email);
    publish({phase:'ready',record:{...record,email},pdfCount:await countPdfs(record.record_id,identity.profile_client_id),queueStatus:'Đã kết nối',pendingCompletion:false,error:null,
      sourceNotice:response.source_synced?'Đã đồng bộ file nguồn mới. Kiểm tra bộ hiện tại trước khi tạo PDF hoặc Hoàn tất.':state.sourceNotice});
  } else publish({phase:'empty',record:null,pdfCount:0,queueStatus:'Đã kết nối',pendingCompletion:false,error:null});
}
async function completePending(pending) {
  publish({phase:'completing',pendingCompletion:true,error:null});
  let response;
  try{response=await queue.request('complete_and_claim_next',identity,pending);}
  catch(error){
    // A committed older operation can be superseded by a source update or a
    // later completion. Never resubmit it as a fresh deletion of the new record.
    if(!['OPERATION_SUPERSEDED','ASSIGNMENT_MISMATCH'].includes(error.message))throw error;
    await chrome.storage.local.remove('pending_completion');
    publish({record:null,pdfCount:0,pendingCompletion:false,sourceNotice:'Thao tác Hoàn tất cũ đã hết hiệu lực. Đã nhận lại dữ liệu hiện tại; không xóa thêm bộ nào.'});
    await applyRecord(await queue.request('get_or_claim_current',identity));return;
  }
  if (response.operation_id!==pending.operation_id) throw new Error('QUEUE_PROTOCOL_ERROR');
  // Clear old fields from every workspace immediately after authoritative success.
  publish({record:null,pdfCount:0});
  await chrome.storage.local.remove('pending_completion');
  await applyRecord(response);
  publish({sourceNotice:response.completion_status==='source_reassigned'?'File nguồn đã thay đổi. Thao tác Hoàn tất cũ đã được hủy; không xóa bộ mới. Kiểm tra bộ hiện tại trước khi tiếp tục.':null});
}
async function recoverIdentityAndClaim() {
  await collisionRecovery();
  // A pending capability copied from another active profile must never be used
  // under a fresh identity. The old operation stays owned by the old client.
  await chrome.storage.local.remove('pending_completion');
  state.pendingCompletion=false;
  await applyRecord(await queue.request('get_or_claim_current',identity));
}
async function claim() {
  publish({phase:'connecting_queue',error:null,queueStatus:'Đang kết nối…'});
  await identities();
  const {pending_completion:pending}=await chrome.storage.local.get('pending_completion');
  if (pending) {
    try { await completePending(pending); return; }
    catch(error) {
      if (error.message!=='IDENTITY_COLLISION') throw error;
      await recoverIdentityAndClaim();
      return;
    }
  }
  publish({phase:'claiming'});
  let response;
  try { response=await queue.request('get_or_claim_current',identity); }
  catch(error) {
    if (error.message!=='IDENTITY_COLLISION') throw error;
    await recoverIdentityAndClaim();
    return;
  }
  await applyRecord(response);
}
function queueError(error) {
  const code=errorCode(error,'QUEUE_ERROR');
  const collision=code==='IDENTITY_COLLISION';
  publish({phase:collision?'identity_collision':'queue_error',record:null,pdfCount:0,queueStatus:'Lỗi kết nối',error:code});
}
async function initialize() {
  if (!initializing) {
    working=true;
    initializing=claim().catch(queueError).finally(()=>{working=false;});
  }
  await initializing;
}
async function command(message) {
  if (message.type==='get_state') { await initialize(); await heartbeat(); return snapshot(); }
  if (working || placing) throw new Error('BUSY');
  if(message.type==='set_email'){
    if(!canGenerate(state) || message.recordId!==state.record?.record_id)throw new Error('INVALID_STATE');
    if(message.expectedEmail!==state.record.email)throw new Error('EMAIL_CHANGED');
    const email=checkedEmail(message.email);
    // Current record only, shared through worker RAM. Never persist an override.
    publish({record:{...state.record,email},generation:null});return snapshot();
  }
  working=true;
  try {
    if (message.type==='retry_queue') { await claim(); }
    else if (message.type==='generate') {
      if (!canGenerate(state)) throw new Error('INVALID_STATE');
      publish({phase:'claiming',error:null});
      // Revalidate assignment before sending fields to the PDF black box. A
      // changed/deleted source record must not silently generate stale input.
      const current=await queue.request('get_or_claim_current',identity);
      if(current.record?.record_id!==state.record.record_id || current.record?.assignment_token!==state.record.assignment_token){
        publish({record:null,pdfCount:0,generation:null});
        await applyRecord(current);
        publish({sourceNotice:'Bộ cũ đã thay đổi hoặc bị xóa trong file nguồn. Đã nhận lại bộ hiện tại; kiểm tra thông tin rồi bấm Generate lần nữa.'});
        return snapshot();
      }
      publish({sourceNotice:current.source_synced?'Đã đồng bộ file nguồn; bộ hiện tại vẫn giữ nguyên.':null});
      publish({phase:'generating_pdf',error:null,pdfStatus:'Đang tạo…',generation:{status:'running'}});
      try {
        const recordId=state.record.record_id,ownerId=identity.profile_client_id;
        const result=await DocumentPdfBridge.requestPdfs(pdfInput(state.record,state.record.email));
        await savePdfPair(recordId,result,ownerId);
        publish({phase:'ready',pdfStatus:'Đã kết nối',pdfCount:await countPdfs(state.record.record_id,identity.profile_client_id),error:null,
          generation:{status:'success',fileCount:2,recordId,request_id:result.request_id}});
      } catch(error) {
        const code=errorCode(error,'PDF_ERROR');
        publish({phase:'pdf_bridge_error',pdfStatus:'Lỗi',error:code,generation:{status:'error',error:code}});
      }
    } else if (message.type==='complete') {
      if (!canComplete(state) || message.recordId!==state.record.record_id || message.confirmed!==true) throw new Error('INVALID_STATE');
      const pending={operation_id:crypto.randomUUID(),record_id:state.record.record_id,assignment_token:state.record.assignment_token};
      // IDs and a capability only. Never store the six fields or email.
      await chrome.storage.local.set({pending_completion:pending});
      await completePending(pending);
    } else throw new Error('INVALID_COMMAND');
  } catch(error) {
    if(error.message==='IDENTITY_COLLISION') {
      try { await recoverIdentityAndClaim(); } catch(recoveryError) { queueError(recoveryError); }
    }
    else if (!['INVALID_STATE','INVALID_COMMAND','BUSY'].includes(error.message)) queueError(error);
    else throw error;
  } finally { working=false; }
  return snapshot();
}
function allowed(sender) { return sender.id===chrome.runtime.id && sender.url?.split(/[?#]/)[0]===chrome.runtime.getURL('workspace.html'); }
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if (!allowed(sender)) return false;
  if(message.type==='open_workspace_tab'){
    openWorkspace().then(()=>reply({ok:true}));return true;
  }
  if(message.type==='place_pdf' || message.type==='place_pdfs'){
    (async()=>{
      if(working || placing)throw new Error('BUSY');
      const ids=message.type==='place_pdf'?[message.pdfId]:message.pdfIds;
      if(!identity || !state.profileClientId || !Number.isInteger(message.windowId))throw new Error('INVALID_STATE');
      if(!Array.isArray(ids) || ids.length<1 || ids.length>2 || ids.some(id=>typeof id!=='string' || !id) || new Set(ids).size!==ids.length)throw new Error('ATTACH_SELECTION_INVALID');
      placing=true;publish();
      try{
        const owned=await Promise.all(ids.map(id=>getOwnedPdf(id,identity.profile_client_id)));
        return await placePdfsOnPage(chrome,owned,message.windowId);
      }finally{placing=false;publish();}
    })().then(attachment=>reply({ok:true,attachment}),error=>reply({ok:false,error:errorCode(error,'ATTACH_TRANSFER_ERROR')}));
    return true;
  }
  command(message).then(state=>reply({ok:true,state}),error=>reply({ok:false,error:errorCode(error,'COMMAND_ERROR')}));
  return true;
});
chrome.runtime.onConnect.addListener(port=>{
  if (port.name!=='workspace' || !allowed(port.sender)) { port.disconnect(); return; }
  viewers.add(port); port.onDisconnect.addListener(()=>viewers.delete(port));
  port.postMessage({type:'state',state:snapshot()});
  void initialize();
});
export function openWorkspace() {
  opening=opening.catch(()=>{}).then(()=>focusWorkspace(chrome)).catch(()=>{});
  return opening;
}
function configurePanel(){
  // Explicit action handling grants activeTab; native auto-toggle may bypass it.
  if(chrome.sidePanel?.setPanelBehavior)void chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:false}).catch(()=>{});
}
configurePanel();
chrome.runtime.onInstalled.addListener(configurePanel);
chrome.runtime.onStartup.addListener(configurePanel);
chrome.action.onClicked.addListener(tab=>{
  // Call before awaiting anything, while the action's user gesture is active.
  if(chrome.sidePanel?.open)void chrome.sidePanel.open({windowId:tab.windowId}).catch(()=>openWorkspace());
  else void openWorkspace();
});
// connectNative keeps the MV3 worker alive; heartbeat also runs when no workspace
// is visible. No automatic completion or PDF retry is ever performed.
async function heartbeat(){
  if (!identity || working || placing || state.phase==='identity_collision') return;
  working=true;
  try {
    const response=await queue.request('heartbeat',identity);
    if (state.phase==='queue_error')await claim();
    else if(Object.hasOwn(response,'current_record_id') && response.current_record_id!==(state.record?.record_id ?? null)){
      publish({record:null,pdfCount:0,generation:null,sourceNotice:'File nguồn đã thay đổi bộ đang dùng. Đã nhận lại dữ liệu hiện tại; kiểm tra trước khi tiếp tục.'});
      await claim();
    }else if(state.phase==='empty' && response.source_synced)await claim();
    else if(response.source_synced)publish({sourceNotice:'Đã đồng bộ file nguồn mới; bộ hiện tại vẫn giữ nguyên.'});
  } catch(error) {
    if(error.message==='IDENTITY_COLLISION') {
      try { await recoverIdentityAndClaim(); } catch(recoveryError) { queueError(recoveryError); }
    } else queueError(error);
  } finally { working=false; }
}
setInterval(()=>void heartbeat(),30000);
