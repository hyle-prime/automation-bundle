import {FIELD_KEYS,sixLines,canGenerate,canComplete,BUSY,acceptState,attachmentFeedback,latestPdfFiles,supportsPdfPair,generationFeedback,emailFor,validEmail} from './core.js';
import {copyFeedback} from './clipboard.js';
import {listPdfs} from './db.js';

const $=id=>document.getElementById(id);
const panelView=new URLSearchParams(location.search).get('view')==='sidepanel';
document.body.classList.toggle('sidepanel',panelView);$('open-tab').hidden=!panelView;
const labels=['School','First name','Last name','Birth month','Birth day','Birth year','Email'];
const phases={booting:'Đang khởi động…',connecting_queue:'Đang kết nối…',claiming:'Đang nhận dữ liệu…',ready:'Sẵn sàng',generating_pdf:'Đang tạo PDF…',completing:'Đang hoàn tất…',empty:'Đã hết dữ liệu',identity_collision:'Xung đột danh tính',queue_error:'Queue Bridge cần kiểm tra',pdf_bridge_error:'PDF Bridge cần kiểm tra'};
let state={phase:'booting',record:null},showHistory=false,lastRecord=null,lastOwner=null,pdfRevision=0,port,reconnectTimer,closed=false;
let urls=new Map(),downloadUrls=new Map(),downloadOptions=new Map(),previewUrls=new Map();
const attachmentStates=new Map();
let emailEditing=false,emailSaving=false,emailEditBase=null,emailRecordKey=null;
function emailEditable(){return state.emailProtocolVersion===1 && canGenerate(state) && !attachmentBusy && !emailSaving;}
function syncEmailControls(){
  if(!$('email-edit'))return;
  const editable=emailEditable();
  $('email-edit').disabled=!editable || emailEditing;
  $('email-reset').disabled=!editable || emailEditing || state.record?.email===emailForSafe();
  $('email-input').disabled=!editable;
  $('email-apply').disabled=!editable;
  $('email-cancel').disabled=emailSaving;
  $('email-editor').hidden=!emailEditing;
  $('email-hint').textContent=state.emailProtocolVersion===1?'Sửa email → Áp dụng → Generate lại. Email giữ nguyên dấu chấm và +alias; PDF cũ không thay đổi. Chỉ giữ trong phiên làm việc hiện tại.':'Nạp lại extension để chỉnh email.';
}
function emailForSafe(){return state.record?emailFor(state.record):'';}
function emailStatus(text,bad=false){$('email-status').textContent=text;$('email-status').hidden=!text;$('email-status').classList.toggle('bad',bad);}
function closeEmailEditor(){emailEditing=false;emailEditBase=null;$('email-input').value='';$('email-input').removeAttribute('aria-invalid');syncAttachmentControls();syncEmailControls();}
async function applyEmail(value,expectedEmail){
  if(!emailEditable())return;
  if(!validEmail(value)){emailStatus('Email chưa hợp lệ. Nhập địa chỉ đầy đủ, không có khoảng trắng.',true);$('email-input').setAttribute('aria-invalid','true');return;}
  const recordId=state.record.record_id;
  emailSaving=true;emailStatus('Đang áp dụng email…');syncEmailControls();syncAttachmentControls();
  try{
    const response=await chrome.runtime.sendMessage({type:'set_email',recordId,expectedEmail,email:value});
    if(!response?.ok){
      const hints={EMAIL_CHANGED:'Email đã đổi ở giao diện khác. Bấm Hủy rồi Sửa email để lấy giá trị mới.',INVALID_EMAIL:'Email chưa hợp lệ.',BUSY:'Đang có thao tác khác. Chờ xong rồi áp dụng email.',INVALID_STATE:'Bộ hiện tại đã thay đổi. Hãy kiểm tra lại trước khi sửa.'};
      emailStatus(hints[response?.error] || 'Chưa xác nhận được email đã áp dụng. Mở lại thanh bên để đối chiếu.',true);return;
    }
    render(response.state);closeEmailEditor();
    if(state.record?.record_id===recordId)emailStatus('Đã áp dụng email. Lần Generate tiếp theo sẽ gửi email này cho cả hai PDF.');
  }catch{emailStatus('Mất kết nối khi áp dụng email. Mở lại thanh bên để đối chiếu trước khi Generate.',true);}
  finally{emailSaving=false;syncEmailControls();syncAttachmentControls();}
}
let selectedPdfIds=new Set(),visiblePdfRows=[],selectionDefaultGroup=null,attachmentBusy=false,historyAvailable=false;
function pdfGroup(pdf){return pdf.request_id || pdf.id;}
function attachmentLocked(){return attachmentBusy || state.attachmentBusy || BUSY.has(state.phase);}
function syncAttachmentControls(){
  const locked=attachmentLocked(),selected=visiblePdfRows.filter(pdf=>selectedPdfIds.has(pdf.id));
  for(const checkbox of document.querySelectorAll('.pdf-select')){checkbox.checked=selectedPdfIds.has(checkbox.dataset.pdfId);checkbox.disabled=locked;}
  for(const button of document.querySelectorAll('.place-file'))button.disabled=locked;
  $('place-selected').textContent=attachmentBusy?'Đang đưa file…':`Đưa file đã chọn lên trang (${selected.length})`;
  $('place-selected').disabled=locked || !selected.length || state.attachmentProtocolVersion!==2;
  $('selected-file-count').textContent=selected.length?`Đã chọn ${selected.length} file${selected.length===2?' · gắn cùng lúc vào một ô upload hỗ trợ nhiều file.':'.'}`:'Chưa chọn file.';
  $('toggle-history').disabled=locked || !historyAvailable;
  $('generate').disabled=attachmentBusy || emailEditing || emailSaving || !supportsPdfPair(state) || !canGenerate(state);
  $('complete').disabled=attachmentBusy || emailEditing || emailSaving || !canComplete(state);
  $('reload-extension').disabled=locked;
  syncEmailControls();
}
async function placeFiles(pdfs,feedback){
  if(attachmentLocked() || !pdfs.length)return;
  attachmentBusy=true;syncAttachmentControls();
  feedback(`Đang chuyển ${pdfs.length} file đã chọn sang trang…`,'pending');
  try{
    const window=await chrome.windows.getCurrent();
    const request=pdfs.length===1?{type:'place_pdf',pdfId:pdfs[0].id}:{type:'place_pdfs',pdfIds:pdfs.map(pdf=>pdf.id)};
    const response=await chrome.runtime.sendMessage({...request,windowId:window.id});
    if(!response?.ok){feedback(attachmentFeedback(response?.error),'error');return;}
    feedback(`Đã đưa ${pdfs.length} file lên thẻ nổi trên ${response.attachment.host}. Bấm Chọn ô tải lên, rồi bấm ô upload ${pdfs.length===2?'cho phép nhiều file ':''}trên website một lần.`,'success');
  }catch{feedback(attachmentFeedback('ATTACH_WORKER_DISCONNECTED'),'error');}
  finally{attachmentBusy=false;syncAttachmentControls();}
}
const fields=[...FIELD_KEYS,'email'];
for(let i=0;i<fields.length;i++) {
  const key=fields[i],row=document.createElement('div'); row.className=`field${i===0 || i===6 ? ' wide':''}`;
  const label=document.createElement('label'); label.textContent=labels[i];label.htmlFor=`value-${key}`;
  const wrap=document.createElement('div');wrap.className='field-value';
  const value=document.createElement('output'); value.id=`value-${key}`;value.textContent='—';
  const button=document.createElement('button');button.className='copy';button.textContent='Copy';button.dataset.field=key;button.disabled=true;button.setAttribute('aria-label',`Copy ${labels[i]}`);
  button.addEventListener('click',()=>doCopy(button,state.record?.[key]));
  wrap.append(value,button);row.append(label,wrap);$('fields').append(row);
  if(key==='email'){
    const controls=document.createElement('div');controls.className='email-actions';
    const edit=document.createElement('button');edit.id='email-edit';edit.className='secondary';edit.textContent='Sửa email';edit.disabled=true;
    const reset=document.createElement('button');reset.id='email-reset';reset.className='secondary';reset.textContent='Dùng email mặc định';reset.disabled=true;
    const editor=document.createElement('form');editor.id='email-editor';editor.className='email-editor';editor.hidden=true;
    const inputLabel=document.createElement('label');inputLabel.htmlFor='email-input';inputLabel.textContent='Email cho lần Generate tiếp theo';
    const input=document.createElement('input');input.id='email-input';input.type='text';input.inputMode='email';input.autocomplete='off';input.spellcheck=false;input.maxLength=254;input.setAttribute('autocapitalize','none');input.setAttribute('aria-describedby','email-hint email-status');
    const apply=document.createElement('button');apply.id='email-apply';apply.type='submit';apply.className='primary';apply.textContent='Áp dụng email';
    const cancel=document.createElement('button');cancel.id='email-cancel';cancel.type='button';cancel.className='secondary';cancel.textContent='Hủy';
    const buttons=document.createElement('div');buttons.className='email-actions';buttons.append(apply,cancel);
    const hint=document.createElement('p');hint.id='email-hint';hint.className='small muted';
    const status=document.createElement('p');status.id='email-status';status.className='email-status small';status.hidden=true;status.setAttribute('role','status');status.setAttribute('aria-live','polite');
    controls.append(edit,reset);editor.append(inputLabel,input,buttons);row.append(controls,editor,hint,status);
    edit.addEventListener('click',()=>{if(!emailEditable())return;emailEditing=true;emailEditBase=state.record.email;input.value=state.record.email;emailStatus('Nhập email rồi bấm Áp dụng email.');syncAttachmentControls();input.focus();input.select();});
    cancel.addEventListener('click',()=>{closeEmailEditor();emailStatus('Đã hủy chỉnh sửa.');edit.focus();});
    editor.addEventListener('submit',event=>{event.preventDefault();void applyEmail(input.value,emailEditBase);});
    input.addEventListener('keydown',event=>{if(event.key==='Escape' && !emailSaving){event.preventDefault();closeEmailEditor();emailStatus('Đã hủy chỉnh sửa.');edit.focus();}});
    reset.addEventListener('click',()=>{if(emailEditable())void applyEmail(emailForSafe(),state.record.email);});
  }
}
function notify(text) { $('notice').textContent=text;$('notice').hidden=false; }
async function doCopy(button,value) {
  if(value===undefined || value===null) return;
  try { await copyFeedback(button,String(value)); } catch { notify('Không thể copy. Hãy chọn giá trị và dùng Ctrl+C.'); }
}
async function send(type,extra={}) {
  try {
    const response=await chrome.runtime.sendMessage({type,...extra});
    if(!response?.ok) throw new Error(response?.error || 'WORKSPACE_DISCONNECTED');
    render(response.state);
  } catch {
    if(type==='generate'){
      $('generation-feedback').hidden=false;$('generation-feedback').classList.add('bad');
      $('generation-feedback').textContent='Chưa nhận được xác nhận tạo đủ 2 PDF. Kiểm tra kết nối hoặc mở lại thanh bên để đối chiếu lịch sử; yêu cầu không được tự gửi lại.';
    }
    notify('Không thể thực hiện. Hãy kết nối lại hoặc mở lại workspace; yêu cầu hoàn tất đang chờ sẽ dùng lại operation_id.');
  }
}
function render(next) {
  if(!acceptState(state,next)) return;
  state=next;
  const nextEmailKey=state.record?`${state.profileClientId}:${state.record.record_id}`:null;
  if(emailRecordKey!==nextEmailKey){emailRecordKey=nextEmailKey;emailEditing=false;emailEditBase=null;$('email-input').value='';$('email-input').removeAttribute('aria-invalid');emailStatus('');}
  if(lastOwner!==state.profileClientId) {
    selectedPdfIds.clear();visiblePdfRows=[];selectionDefaultGroup=null;
    $('selected-attachment-feedback').hidden=true;
    lastOwner=state.profileClientId;attachmentStates.clear(); releaseVisibleUrls(); $('pdf-list').replaceChildren(); $('pdf-count').textContent='0';
  }
  $('phase').textContent=phases[state.phase] || state.phase;
  $('extension-id').textContent=state.extensionId || chrome.runtime.id;
  $('queue-status').textContent=state.queueStatus;$('pdf-status').textContent=state.pdfStatus;
  $('queue-dot').className=state.queueStatus==='Đã kết nối'?'ok':state.queueStatus==='Lỗi kết nối'?'bad':'';
  $('pdf-dot').className=state.pdfStatus==='Đã kết nối'?'ok':state.pdfStatus==='Lỗi'?'bad':'';
  $('record-id').textContent=state.record?.record_id || '—';
  $('current-pdf-count').textContent=state.pdfCount || 0;
  $('fields').hidden=!state.record;$('empty').hidden=state.phase!=='empty';
  $('placeholder').hidden=!!state.record || state.phase==='empty';
  $('placeholder').textContent=BUSY.has(state.phase)?'Đang kết nối hàng đợi…':'Kết nối Queue Bridge để nhận dữ liệu.';
  for(const key of fields) {
    $(`value-${key}`).textContent=state.record?.[key] ?? '—';
    document.querySelector(`[data-field="${key}"]`).disabled=!state.record || state.phase==='completing';
  }
  const pairReady=supportsPdfPair(state),checking=state.phase==='booting',attachmentReady=state.attachmentProtocolVersion===2;
  $('runtime-message').textContent=pairReady?(attachmentReady?'Chế độ 2 PDF đã sẵn sàng.':'Chế độ 2 PDF đã sẵn sàng. Nạp lại extension để đưa cả hai file lên trang cùng lúc.'):checking?'Đang kiểm tra chế độ nhận 2 PDF…':'Phần chạy nền chưa xác nhận hỗ trợ 2 PDF. Nạp lại extension rồi mở lại bằng icon; bộ hiện tại và lịch sử vẫn giữ.';
  $('runtime-check').classList.toggle('bad',(!pairReady || !attachmentReady) && !checking);
  $('reload-extension').hidden=(pairReady && attachmentReady) || checking;$('reload-extension').disabled=BUSY.has(state.phase) || attachmentBusy || state.attachmentBusy;
  const feedback=generationFeedback(state.generation);
  $('generation-feedback').textContent=feedback;$('generation-feedback').hidden=!feedback;
  $('generation-feedback').classList.toggle('bad',state.generation?.status==='error');
  $('source-feedback').textContent=state.sourceNotice || '';$('source-feedback').hidden=!state.sourceNotice;
  $('generate').disabled=attachmentBusy || emailEditing || emailSaving || !pairReady || !canGenerate(state);$('complete').disabled=attachmentBusy || emailEditing || emailSaving || !canComplete(state);
  syncEmailControls();
  $('copy-six').disabled=!state.record || state.phase==='completing';
  $('generate').textContent=state.phase==='generating_pdf'?'ĐANG TẠO PDF…':'GENERATE PDF';
  $('complete').textContent=state.phase==='completing'?'ĐANG HOÀN TẤT…':'HOÀN TẤT BỘ HIỆN TẠI';
  $('error').hidden=!state.error;
  $('retry').hidden=!['queue_error','identity_collision'].includes(state.phase);
  if(state.error) {
    const isPdf=state.phase==='pdf_bridge_error';
    $('error-title').textContent=isPdf && state.error==='PDF_BRIDGE_UNAUTHORIZED'?'PDF Bridge chưa được cấp quyền':isPdf?'Không thể tạo PDF':'Không thể nhận dữ liệu';
    const messages={SOURCE_CHANGED:'File nguồn đã thay đổi bên ngoài. Queue Bridge đã dừng để tránh xóa nhầm. Quản trị viên cần đối chiếu nguồn và trạng thái trước khi tiếp tục.',RECOVERY_CONFLICT:'Nguồn và giao dịch đang chờ không khớp. Đã dừng để tránh xóa nhầm.',IDENTITY_COLLISION:'Danh tính đang được dùng bởi phiên khác. Dữ liệu phiên đó không được hiển thị. Đã giới hạn đổi danh tính một lần trong phiên browser.',PDF_BRIDGE_UNAUTHORIZED:'PDF Bridge chưa được cấp quyền. Nhờ quản trị viên cấp quyền cho Extension ID bên dưới qua quy trình riêng của dịch vụ.',PDF_STORAGE_ERROR:'Không lưu được PDF vào IndexedDB. Kiểm tra dung lượng profile rồi thử lại.'};
    Object.assign(messages,{
      SOURCE_FORMAT:'File nguồn chưa đúng định dạng 8 dòng mỗi bộ hoặc đang lưu dở. Lưu xong file hợp lệ rồi bấm Kết nối lại; dữ liệu Queue chưa bị thay bằng nội dung lỗi.',
      SOURCE_UPDATING:'File nguồn vừa thay đổi trong lúc xử lý. Queue chưa xóa bộ mới; bấm Kết nối lại khi file đã lưu xong.',
      SOURCE_LOCKED:'File nguồn đang bị chương trình khác khóa. Lưu xong/đóng trình sửa file rồi bấm Kết nối lại.',
      PDF_PAIR_REQUIRED:'Host chưa trả đủ Transcript và Enrollment Verification. Cả lượt chưa được lưu.',
      PDF_MISSING_FILE_OR_CHUNK:'Chưa nhận đủ hai file và các chunk. Cả lượt chưa được lưu; có thể bấm Generate để thử lại.',
      PDF_HASH_MISMATCH:'SHA-256 của một file không khớp. Đã hủy cả cặp PDF mới; lịch sử cũ vẫn giữ.',
      PDF_SIZE_MISMATCH:'Số byte của một file không khớp. Đã hủy cả cặp PDF mới.',
      PDF_PAGE_COUNT_MISMATCH:'Số trang host khai báo phải là Transcript 4 trang và Enrollment Verification 1 trang. Cả lượt chưa được lưu.',
      PDF_DISCONNECTED:'Host ngắt kết nối khi chưa nhận và kiểm tra xong cả hai PDF. Cả lượt chưa được lưu; có thể bấm Generate để thử lại.'
    });
    $('error-text').textContent=`${messages[state.error] || (isPdf?'Kiểm tra kết nối PDF Bridge rồi bấm GENERATE PDF để thử lại. Không tự gửi lại yêu cầu tạo PDF.':'Kiểm tra cài đặt Queue Bridge rồi kết nối lại.')} Mã lỗi: ${state.error}. Extension ID: ${chrome.runtime.id}`;
  }
  const id=state.record?.record_id || null;
  if(lastRecord!==id) {
    lastRecord=id; $('notice').hidden=true;
    if($('confirm-dialog').open) $('confirm-dialog').close('cancel');
    for(const button of document.querySelectorAll('[data-field],#copy-six')) {clearTimeout(button._copyTimer);button.textContent=button.dataset.originalLabel || (button.id==='copy-six'?'Copy 6 dòng':'Copy');button.classList.remove('copied');}
  }
  void renderPdfs();
}
function releaseVisibleUrls() { for(const url of urls.values()) URL.revokeObjectURL(url); urls.clear(); }
async function renderPdfs() {
  const revision=++pdfRevision;
  try {
    const rows=await listPdfs(state.profileClientId); if(revision!==pdfRevision) return;
    releaseVisibleUrls(); $('pdf-count').textContent=rows.length;$('pdf-list').replaceChildren();
    if(!rows.length) { const empty=document.createElement('p');empty.className='pdf-empty';empty.textContent='Chưa có PDF trong profile này.\nTạo file từ bộ dữ liệu hiện tại.';$('pdf-list').append(empty); }
    const latest=latestPdfFiles(rows);
    visiblePdfRows=showHistory?rows:latest;
    const newestGroup=latest[0]?pdfGroup(latest[0]):null;
    if(selectionDefaultGroup!==newestGroup)$('selected-attachment-feedback').hidden=true;
    const retained=new Set(visiblePdfRows.filter(pdf=>selectedPdfIds.has(pdf.id)).map(pdf=>pdf.id));
    if(selectionDefaultGroup!==newestGroup || (selectedPdfIds.size>0 && retained.size===0))selectedPdfIds=new Set(latest.map(pdf=>pdf.id));
    else selectedPdfIds=retained;
    selectionDefaultGroup=newestGroup;$('upload-selection').hidden=!rows.length;
    for(const pdf of visiblePdfRows) {
      const url=URL.createObjectURL(pdf.blob);urls.set(pdf.id,url);
      const card=document.createElement('article');card.className='pdf-card';card.draggable=true;card.dataset.kind=pdf.kind || 'legacy';card.dataset.pdfId=pdf.id;
      card.addEventListener('dragstart',event=>{
        if(event.dataTransfer) {
          try{event.dataTransfer.items.add(new File([pdf.blob],pdf.fileName,{type:'application/pdf',lastModified:Date.parse(pdf.createdAt)}));}catch{}
          event.dataTransfer.setData('DownloadURL',`application/pdf:${pdf.fileName.replace(/:/g,'_')}:${url}`);event.dataTransfer.effectAllowed='copy';
        }
      });
      const badge=document.createElement('span');badge.className='pdf-label';
      const kindLabel=pdf.kind==='transcript'?'Transcript':pdf.kind==='enrollment_verification'?'Enrollment Verification':'PDF';
      const selection=document.createElement('label');selection.className='pdf-selection';
      const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.className='pdf-select';checkbox.dataset.pdfId=pdf.id;
      checkbox.checked=selectedPdfIds.has(pdf.id);checkbox.setAttribute('aria-label',`Chọn ${kindLabel}`);
      const selectionLabel=document.createElement('span');selectionLabel.textContent=`Chọn ${kindLabel}`;
      checkbox.addEventListener('change',()=>{
        $('selected-attachment-feedback').hidden=true;
        if(checkbox.checked){
          const previous=visiblePdfRows.find(row=>selectedPdfIds.has(row.id));
          if(previous && pdfGroup(previous)!==pdfGroup(pdf))selectedPdfIds.clear();
          selectedPdfIds.add(pdf.id);
        }else selectedPdfIds.delete(pdf.id);
        syncAttachmentControls();
      });
      selection.append(checkbox,selectionLabel);
      badge.textContent=`${latest.some(row=>row.id===pdf.id)?'LƯỢT MỚI NHẤT':'ĐÃ LƯU'} · ${kindLabel}${pdf.pages?` · ${pdf.pages} trang (host)`:''}`;
      const name=document.createElement('h3');name.textContent=pdf.fileName;
      const time=document.createElement('time');time.dateTime=pdf.createdAt;time.textContent=new Date(pdf.createdAt).toLocaleString('vi-VN');
      const linkage=document.createElement('p');linkage.className='pdf-linkage small muted';
      linkage.textContent=pdf.request_id?`${pdf.recordId} · Request: ${pdf.request_id}`:`${pdf.recordId} · PDF cũ`;
      const actions=document.createElement('div');actions.className='pdf-actions';
      const open=document.createElement('button');open.textContent='Mở';open.addEventListener('click',async()=>{
        // A separate URL survives list rerenders while this workspace stays open.
        const opened=URL.createObjectURL(pdf.blob);
        try {const tab=await chrome.tabs.create({url:opened});previewUrls.set(tab.id,opened);}catch{URL.revokeObjectURL(opened);notify('Không thể mở PDF.');}
      });
      const download=document.createElement('button');download.textContent='Tải xuống';
      download.addEventListener('click',()=>startDownload(pdf,false,download));
      const reveal=document.createElement('button');reveal.textContent='Lưu & mở thư mục';
      reveal.addEventListener('click',()=>startDownload(pdf,true,reveal));
      const copy=document.createElement('button');copy.textContent='Copy tên file';copy.addEventListener('click',()=>doCopy(copy,pdf.fileName));
      const feedback=document.createElement('p');feedback.className='attachment-feedback';feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
      const place=document.createElement('button');place.textContent='Đưa lên trang';place.className='place-file';
      function presentAttachment(){
        const current=attachmentStates.get(pdf.id);
        const liveCard=[...document.querySelectorAll('.pdf-card')].find(node=>node.dataset.pdfId===pdf.id);
        const liveFeedback=liveCard?.querySelector('.attachment-feedback') || feedback,livePlace=liveCard?.querySelector('.place-file') || place;
        liveFeedback.hidden=!current;liveFeedback.textContent=current?.text || '';liveFeedback.classList.toggle('bad',current?.kind==='error');
        livePlace.disabled=attachmentLocked();livePlace.textContent=current?.kind==='pending'?'Đang đưa…':'Đưa lên trang';
        return liveFeedback;
      }
      function attachmentNotice(text,kind){
        attachmentStates.set(pdf.id,{text,kind});const liveFeedback=presentAttachment();notify(text);
        liveFeedback.scrollIntoView({block:'nearest'});
      }
      presentAttachment();place.addEventListener('click',()=>placeFiles([pdf],attachmentNotice));
      actions.append(place,open,download,reveal,copy);card.append(selection,badge,name,time,linkage,actions,feedback);$('pdf-list').append(card);
    }
    $('toggle-history').textContent=showHistory?'Ẩn file cũ':'Xem file cũ';$('toggle-history').setAttribute('aria-expanded',String(showHistory));historyAvailable=rows.length>latest.length;
    syncAttachmentControls();
  } catch { notify('Không đọc được lịch sử PDF trong IndexedDB.'); }
}
function releaseDownload(id) {const url=downloadUrls.get(id);if(url)URL.revokeObjectURL(url);downloadUrls.delete(id);}
function finishDownload(id,status){
  const options=downloadOptions.get(id);downloadOptions.delete(id);releaseDownload(id);
  if(!options)return;
  if(status==='complete' && options.reveal){
    try{chrome.downloads.show(id);notify('Đã lưu và yêu cầu mở thư mục. Kéo file thật từ thư mục vào vùng tải lên trên trang.');}
    catch{notify('Đã lưu file. Mở mục Tải xuống của trình duyệt để tìm file và kéo lên trang.');}
  }else if(status==='interrupted')notify('Tải xuống bị gián đoạn hoặc đã hủy. Bạn có thể thử lại.');
}
async function startDownload(pdf,reveal,button){
  button.disabled=true;
  const downloadable=URL.createObjectURL(pdf.blob);
  try{
    const id=await chrome.downloads.download({url:downloadable,filename:pdf.fileName,saveAs:true});
    downloadUrls.set(id,downloadable);downloadOptions.set(id,{reveal});
    const items=await chrome.downloads.search({id});
    if(items[0] && ['complete','interrupted'].includes(items[0].state))finishDownload(id,items[0].state);
  }catch{URL.revokeObjectURL(downloadable);notify('Tải xuống đã hủy hoặc thất bại.');}
  finally{button.disabled=false;}
}
chrome.downloads.onChanged.addListener(delta=>{if(delta.state && ['complete','interrupted'].includes(delta.state.current))finishDownload(delta.id,delta.state.current);});
chrome.tabs.onRemoved.addListener(id=>{const url=previewUrls.get(id);if(url)URL.revokeObjectURL(url);previewUrls.delete(id);});
$('copy-six').addEventListener('click',()=>state.record && doCopy($('copy-six'),sixLines(state.record)));
$('place-selected').addEventListener('click',()=>{
  if(state.attachmentProtocolVersion!==2)return;
  const pdfs=visiblePdfRows.filter(pdf=>selectedPdfIds.has(pdf.id));
  void placeFiles(pdfs,(text,kind)=>{
    const feedback=$('selected-attachment-feedback');feedback.hidden=false;feedback.textContent=text;
    feedback.classList.toggle('bad',kind==='error');feedback.scrollIntoView({block:'nearest'});
  });
});
$('generate').addEventListener('click',()=>{if(emailEditing || emailSaving || !supportsPdfPair(state) || !canGenerate(state))return; $('notice').hidden=true;void send('generate'); });
$('reload-extension').addEventListener('click',()=>{
  if(attachmentLocked())return;
  $('reload-extension').disabled=true;
  $('runtime-message').textContent='Đang nạp lại extension. Sau khi thanh bên đóng, bấm icon extension để mở lại.';
  try{chrome.runtime.reload();}catch{$('reload-extension').disabled=false;$('runtime-message').textContent='Chưa nạp lại được. Mở chrome://extensions và bấm Tải lại trên GoLogin Student Workspace.';}
});
$('retry').addEventListener('click',()=>send('retry_queue'));
$('refresh-empty').addEventListener('click',()=>send('retry_queue'));
$('complete').addEventListener('click',()=>{if(canComplete(state)){$('confirm-record').textContent=state.record.record_id;$('confirm-dialog').dataset.recordId=state.record.record_id;$('confirm-dialog').returnValue='';$('confirm-dialog').showModal();}});
$('confirm-dialog').addEventListener('close',()=>{if($('confirm-dialog').returnValue==='confirm')void send('complete',{confirmed:true,recordId:$('confirm-dialog').dataset.recordId});delete $('confirm-dialog').dataset.recordId;$('confirm-record').textContent='';});
$('toggle-history').addEventListener('click',()=>{showHistory=!showHistory;void renderPdfs();});
$('open-tab').addEventListener('click',()=>{void chrome.runtime.sendMessage({type:'open_workspace_tab'}).catch(()=>notify('Không mở được tab workspace.'));});
function connect() {
  port=chrome.runtime.connect({name:'workspace'});
  port.onMessage.addListener(message=>{if(message.type==='state') render(message.state);});
  port.onDisconnect.addListener(()=>{void chrome.runtime.lastError;if(closed)return;notify('Workspace mất kết nối. Đang kết nối lại…');clearTimeout(reconnectTimer);reconnectTimer=setTimeout(connect,1500);});
  void send('get_state');
}
window.addEventListener('pagehide',()=>{closed=true;clearTimeout(reconnectTimer);releaseVisibleUrls();for(const url of [...downloadUrls.values(),...previewUrls.values()])URL.revokeObjectURL(url);downloadUrls.clear();downloadOptions.clear();previewUrls.clear();port?.disconnect();});
connect();
