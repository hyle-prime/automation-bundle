// Isolated Chromium profile. Native Messaging is replaced in the *test worker*
// before any workspace opens. No real queue, PDF host, PDF file or registry access.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=fileURLToPath(new URL('../',import.meta.url));
const temp=await mkdtemp(path.join(os.tmpdir(),'student-workspace-browser-test-'));
const results=[];let context;
const pass=name=>{results.push(name);process.stdout.write(`PASS ${name}\n`);};
try {
  context=await chromium.launchPersistentContext(temp,{executablePath:process.env.CHROMIUM_PATH || undefined,headless:true,args:['--enable-unsafe-extension-debugging',`--disable-extensions-except=${root}`,`--load-extension=${root}`],viewport:{width:1180,height:940}});
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker',{timeout:15000});
  const extensionId=new URL(worker.url()).host;
  process.stdout.write(`Observed extension ID: ${extensionId}\n`);
  assert.equal(extensionId,'lobomkiobipjkcmlmnafkdlpmidlhmmk');
  pass('Manifest V3 unpacked loaded in isolated Chromium');
  await worker.evaluate(()=>{
    const event=()=>{const listeners=[];return {addListener:f=>listeners.push(f),emit:m=>listeners.forEach(f=>f(m))};};
    globalThis.fixture={claims:0,pdfRequests:[],completes:[],operations:new Map(),index:0,failPdf:false,collision:0,dropComplete:false,current:null};
    const makeRecord=index=>({record_id:`STU-${String(index+1).padStart(6,'0')}`,assignment_token:`fixture-token-${index}`,school:'Fixture University',first_name:`Test${index+1}`,last_name:'Learner',birth_month:'1',birth_day:'15',birth_year:'2003'});
    chrome.runtime.connectNative=host=>{
      const port={onMessage:event(),onDisconnect:event(),closed:false,disconnect(){if(!port.closed){port.closed=true;port.onDisconnect.emit();}},postMessage:message=>{
        queueMicrotask(async()=>{
          const f=globalThis.fixture;
          const emit=result=>port.onMessage.emit({request_id:message.request_id,...result});
          if(host==='com.local.student_queue_bridge') {
            if(f.collision>0 && (!f.collisionAction || message.action===f.collisionAction)){f.collision--;emit({ok:false,error:{code:'IDENTITY_COLLISION'}});return;}
            if(message.action==='heartbeat'){
              emit(f.pauseHeartbeat?{ok:false,error:{code:'QUEUE_DISCONNECTED'}}:{ok:true,status:'alive',
                ...(f.includeHeartbeatCurrent?{current_record_id:f.current?.record_id ?? null,source_synced:!!f.sourceSynced}:{})});return;
            }
            if(message.action==='get_or_claim_current') { f.claims++;f.current ||= f.index<3?makeRecord(f.index):null; }
            if(message.action==='complete_and_claim_next') {
              f.completes.push(message.operation_id);
              if(f.completeError){const code=f.completeError;f.completeError=null;emit({ok:false,error:{code}});return;}
              if(f.reassignComplete){
                f.reassignComplete=false;f.current={...f.current,record_id:'STU-900003',assignment_token:'fixture-external-complete'};
                f.operations.set(message.operation_id,f.current);
                emit({ok:true,status:'ready',record:f.current,operation_id:message.operation_id,completion_status:'source_reassigned'});return;
              }
              if(!f.operations.has(message.operation_id)) {f.index++;f.current=f.index<3?makeRecord(f.index):null;f.operations.set(message.operation_id,f.current);}
              else f.current=f.operations.get(message.operation_id);
              // Keep the outage until explicit completion retry. Otherwise the
              // production heartbeat can recover between UI wait and click.
              if(f.dropComplete){f.dropComplete=false;f.pauseHeartbeat=true;port.disconnect();return;}
              f.pauseHeartbeat=false;
              emit({ok:true,status:f.current?'ready':'empty',record:f.current,operation_id:message.operation_id});return;
            }
            emit({ok:true,status:f.current?'ready':'empty',record:f.current});
          } else {
            f.pdfRequests.push(message.request_id);
            (f.emailChecks ||= []).push(message.input.email==='First.Last+Fall2026@Example.COM');
            if(f.holdPdf) await new Promise(resolve=>f.releasePdf=resolve);
            if(f.failPdf){port.disconnect();return;}
            if(f.singlePdf){emit({status:'complete',chunk_count:1,file_name:'legacy-fixture.pdf'});emit({type:'pdf_chunk',chunk_index:0,data:'AQ=='});return;}
            // Arbitrary opaque bytes: exercises transport, never a generator.
            const payloads=[new Uint8Array([0,255,17,9,22,38,99,12]),new Uint8Array([3,0,77,26,201,88])];
            const files=await Promise.all(payloads.map(async(bytes,file_index)=>({file_index,kind:['transcript','enrollment_verification'][file_index],
              filename:`fixture-${f.pdfRequests.length}-${file_index===0?'transcript':'enrollment'}.pdf`,pages:[4,1][file_index],content_type:'application/pdf',
              byte_count:bytes.length,chunk_count:2,sha256:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('')})));
            if(f.badHash) files[1].sha256='0'.repeat(64);
            emit({status:'processing'});
            emit({status:'complete',files});
            for(const [file_index,chunk_index] of [[1,1],[0,1],[1,0],[0,0]]){
              const bytes=payloads[file_index],middle=bytes.length/2;
              emit({type:'pdf_chunk',file_index,chunk_index,chunk_count:2,data:btoa(String.fromCharCode(...bytes.slice(chunk_index*middle,(chunk_index+1)*middle)))});
            }
          }
        });
      }};return port;
    };
  });
  // Full-tab compatibility path. Actual icon/side-panel behavior is covered by
  // browser-attachment.test.mjs without navigating away from the target page.
  const workspaceUrl=`chrome-extension://${extensionId}/workspace.html`;
  await worker.evaluate(async()=>{const url=chrome.runtime.getURL('workspace.html');await chrome.tabs.create({url});});
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  let page=context.pages().find(p=>p.url()===workspaceUrl) || await context.waitForEvent('page');
  await page.waitForURL(workspaceUrl);
  assert.ok(page);
  const logs=[];page.on('console',msg=>logs.push(msg.text()));page.on('pageerror',error=>logs.push(error.message));
  await page.locator('#phase').filter({hasText:'Sẵn sàng'}).waitFor();
  assert.equal(context.pages().filter(p=>p.url()===workspaceUrl).length,1);
  pass('Full-tab workspace remains available alongside side-panel mode');
  // Verify actual observed DOM before querying/clicking each current repo control.
  const controls=await page.locator('button[data-field]').evaluateAll(nodes=>nodes.map(n=>({field:n.dataset.field,label:n.getAttribute('aria-label'),visible:!!n.offsetParent})));
  assert.equal(controls.length,7);assert.ok(controls.every(c=>c.visible&&c.label));
  for(const control of controls) {
    const expected=await page.locator(`#value-${control.field}`).textContent();
    const button=page.locator(`[data-field="${control.field}"]`);
    await button.click();assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),expected);
    assert.equal(await button.textContent(),'Đã copy ✓');
  }
  await page.getByRole('button',{name:'Copy 6 dòng',exact:true}).click();
  assert.ok((await page.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,'\n')==='Fixture University\nTest1\nLearner\n1\n15\n2003','Six-line clipboard mismatch (values omitted)');
  pass('All seven Copy controls and Copy 6 dòng write exact values');
  await page.waitForFunction(()=>document.querySelector('[data-field="school"]').textContent==='Copy');
  pass('Copy feedback resets automatically after its bounded interval');
  // Exercise fallback and preserved text selection, not just the preferred API.
  const fallback=await page.evaluate(async()=>{
    const {copyText}=await import('./clipboard.js');
    const output=document.getElementById('value-school');const range=document.createRange();range.selectNodeContents(output);
    const selection=getSelection();selection.removeAllRanges();selection.addRange(range);const before=selection.toString();
    const original=navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText=async()=>{throw new Error('fixture denied');};
    await copyText('fallback-value');navigator.clipboard.writeText=original;
    return selection.toString()===before;
  });
  assert.equal(fallback,true);assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'fallback-value');
  pass('Clipboard fallback preserves selection');
  const second=await context.newPage();await second.goto(workspaceUrl);
  await second.locator('#phase').filter({hasText:'Sẵn sàng'}).waitFor();
  assert.equal(await worker.evaluate(()=>fixture.claims),1);
  assert.equal(await page.locator('#record-id').textContent(),await second.locator('#record-id').textContent());
  await page.bringToFront();
  pass('Two workspace tabs share one assignment and one claim');
  // Reproduce new UI talking to an older worker: both state channels omit
  // capability metadata. It must block Generate without creating a PDF.
  const stale=await context.newPage();
  await stale.addInitScript(()=>{
    const withoutCapability=state=>{const copy={...state};delete copy.pdfProtocolVersion;delete copy.workerBuild;delete copy.generation;return copy;};
    const connect=chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect=(...args)=>{
      const port=connect(...args),add=port.onMessage.addListener.bind(port.onMessage);
      port.onMessage.addListener=fn=>add(message=>fn(message.type==='state'?{...message,state:withoutCapability(message.state)}:message));return port;
    };
    const send=chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage=async(...args)=>{const response=await send(...args);return response?.state?{...response,state:withoutCapability(response.state)}:response;};
    globalThis.reloadCalled=false;chrome.runtime.reload=()=>{reloadCalled=true;};
  });
  await stale.goto(workspaceUrl);await stale.locator('#runtime-message').filter({hasText:'Phần chạy nền chưa xác nhận'}).waitFor();
  assert.equal(await stale.locator('#generate').isDisabled(),true);
  assert.equal(await worker.evaluate(()=>fixture.pdfRequests.length),0);
  await stale.getByRole('button',{name:'Nạp lại extension',exact:true}).click();
  assert.equal(await stale.evaluate(()=>reloadCalled),true);
  await stale.close();await page.bringToFront();
  pass('Updated UI detects an old worker, blocks Generate and offers runtime reload without resetting storage');
  await page.getByRole('button',{name:'Sửa email',exact:true}).click();
  assert.equal(await page.locator('#generate').isDisabled(),true);
  await page.setViewportSize({width:400,height:900});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  if(process.env.STUDENT_TEST_SCREENSHOT)await page.screenshot({path:process.env.STUDENT_TEST_SCREENSHOT.replace(/\.png$/,'-editor.png'),fullPage:true});
  await page.setViewportSize({width:1180,height:940});
  await page.locator('#email-input').fill('invalid email');
  await page.getByRole('button',{name:'Áp dụng email',exact:true}).click();
  await page.locator('#email-status').filter({hasText:'Email chưa hợp lệ'}).waitFor();
  await page.locator('#email-input').press('Escape');
  assert.equal(await page.locator('#email-editor').isVisible(),false);
  assert.equal(await worker.evaluate(()=>fixture.pdfRequests.length),0);
  const rejected=await page.evaluate(()=>chrome.runtime.sendMessage({type:'set_email',recordId:'STU-000001',expectedEmail:'test1.learner@usm.edu',email:'bad\r\nemail'}));
  assert.equal(rejected.ok,false);assert.equal(rejected.error,'INVALID_EMAIL');
  assert.equal(await page.locator('#phase').textContent(),'Sẵn sàng');
  pass('Invalid email is rejected by UI and worker without generation or losing the current record');
  await second.getByRole('button',{name:'Sửa email',exact:true}).click();
  await second.locator('#email-input').fill('Other+Draft@example.com');
  await page.getByRole('button',{name:'Sửa email',exact:true}).click();
  await page.locator('#email-input').fill('First.Last+Fall2026@Example.COM');
  await page.getByRole('button',{name:'Áp dụng email',exact:true}).click();
  await page.locator('#email-editor').waitFor({state:'hidden'});
  assert.equal(await page.locator('#value-email').textContent(),'First.Last+Fall2026@Example.COM');
  await second.locator('#value-email').filter({hasText:'First.Last+Fall2026@Example.COM'}).waitFor();
  await second.getByRole('button',{name:'Áp dụng email',exact:true}).click();
  await second.locator('#email-status').filter({hasText:'Email đã đổi ở giao diện khác'}).waitFor();
  await second.getByRole('button',{name:'Hủy',exact:true}).click();await page.bringToFront();
  await page.getByRole('button',{name:'Copy Email',exact:true}).click();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'First.Last+Fall2026@Example.COM');
  await page.getByRole('button',{name:'Dùng email mặc định',exact:true}).click();
  await page.locator('#value-email').filter({hasText:'test1.learner@usm.edu'}).waitFor();
  await page.getByRole('button',{name:'Sửa email',exact:true}).click();await page.locator('#email-input').fill('First.Last+Fall2026@Example.COM');
  await page.getByRole('button',{name:'Áp dụng email',exact:true}).click();await page.locator('#email-editor').waitFor({state:'hidden'});
  await page.reload();await page.locator('#phase').filter({hasText:'Sẵn sàng'}).waitFor();
  assert.equal(await page.locator('#value-email').textContent(),'First.Last+Fall2026@Example.COM');
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'retry_queue'}));
  assert.equal(await page.locator('#value-email').textContent(),'First.Last+Fall2026@Example.COM');
  pass('Email override syncs across tabs, preserves dot/alias/case, copies exactly, resets and survives UI reload/reclaim');
  await worker.evaluate(()=>fixture.holdPdf=true);
  await page.getByRole('button',{name:'GENERATE PDF',exact:true}).click();
  await page.locator('#phase').filter({hasText:'Đang tạo PDF…'}).waitFor();
  assert.equal(await page.locator('#generate').isDisabled(),true);assert.equal(await page.locator('#complete').isDisabled(),true);
  const duplicate=await second.evaluate(()=>chrome.runtime.sendMessage({type:'generate'}));assert.equal(duplicate.ok,false);assert.equal(duplicate.error,'BUSY');
  assert.equal(await page.locator('#email-edit').isDisabled(),true);
  const busyEmail=await second.evaluate(()=>chrome.runtime.sendMessage({type:'set_email',recordId:'STU-000001',expectedEmail:'First.Last+Fall2026@Example.COM',email:'later@example.com'}));
  assert.equal(busyEmail.ok,false);assert.equal(busyEmail.error,'BUSY');
  await worker.evaluate(()=>{fixture.holdPdf=false;fixture.releasePdf();});
  await page.locator('#current-pdf-count').filter({hasText:/^2$/}).waitFor();
  await page.locator('#generation-feedback').filter({hasText:'đã lưu đủ 2 PDF'}).waitFor();
  pass('Generate locks both actions and rejects a second tab double-submit');
  await page.getByRole('button',{name:'GENERATE PDF',exact:true}).click();
  await page.locator('#current-pdf-count').filter({hasText:/^4$/}).waitFor();
  assert.equal(await page.locator('#record-id').textContent(),'STU-000001');
  await page.waitForFunction(()=>document.querySelectorAll('.pdf-card').length===2);
  assert.equal(await second.locator('#current-pdf-count').textContent(),'4');
  const ids=await worker.evaluate(()=>fixture.pdfRequests);assert.equal(new Set(ids).size,2);
  assert.equal(await worker.evaluate(()=>fixture.emailChecks.length===2 && fixture.emailChecks.every(Boolean)),true);
  assert.equal(await worker.evaluate(async()=>JSON.stringify(await chrome.storage.local.get(null)).includes('First.Last+Fall2026')),false);
  assert.equal(await worker.evaluate(async()=>JSON.stringify(await chrome.storage.session.get(null)).includes('First.Last+Fall2026')),false);
  const pairs=await page.evaluate(async()=>{const {listPdfs}=await import('./db.js');const {profile_client_id}=await chrome.storage.local.get('profile_client_id');return (await listPdfs(profile_client_id)).map(({kind,request_id,recordId,fileName,pages,byte_count,blob})=>({kind,request_id,recordId,fileName,pages,byte_count,size:blob.size}));});
  assert.equal(pairs.length,4);
  for(const id of ids){const pair=pairs.filter(p=>p.request_id===id);assert.equal(pair.length,2);assert.deepEqual(pair.map(p=>p.kind),['transcript','enrollment_verification']);assert.deepEqual(pair.map(p=>p.pages),[4,1]);assert.ok(pair.every(p=>p.recordId==='STU-000001' && p.byte_count===p.size));assert.notEqual(pair[0].fileName,pair[1].fileName);}
  await page.getByRole('button',{name:'Xem file cũ',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.pdf-card').length===4);
  await page.getByRole('button',{name:'Ẩn file cũ',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.pdf-card').length===2);
  pass('Generate twice saves two pairs sharing record/request IDs; latest pair/history toggle');
  assert.equal(await page.evaluate(async()=>{const {listPdfs}=await import('./db.js');const {profile_client_id}=await chrome.storage.local.get('profile_client_id');return (await listPdfs(profile_client_id)).every(row=>!Object.hasOwn(row,'email') && !Object.hasOwn(row,'input'));}),true);
  pass('Both native requests receive the exact custom email; no email/input copy is persisted alongside PDFs');
  const transcript=page.locator('.pdf-card[data-kind="transcript"]');assert.equal(await transcript.count(),1);
  // Inspect drag payload, without opening/downloading/reading a PDF.
  assert.equal(await transcript.evaluate(card=>{const data=new DataTransfer();card.dispatchEvent(new DragEvent('dragstart',{dataTransfer:data}));return data.getData('DownloadURL').startsWith('application/pdf:fixture-2-transcript.pdf:blob:');}),true);
  pass('PDF card exposes Chromium DownloadURL drag payload');
  await page.evaluate(()=>{
    globalThis.fixtureCalls={};
    chrome.tabs.create=async options=>{fixtureCalls.open=options;return {id:999999};};
    chrome.downloads.download=async options=>{fixtureCalls.download=options;return 999998;};
    chrome.downloads.search=async()=>[{state:'complete'}];
  });
  await transcript.getByRole('button',{name:'Mở',exact:true}).click();
  await transcript.getByRole('button',{name:'Tải xuống',exact:true}).click();
  await transcript.getByRole('button',{name:'Copy tên file',exact:true}).click();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'fixture-2-transcript.pdf');
  assert.equal(await page.evaluate(()=>fixtureCalls.open.url.startsWith('blob:') && fixtureCalls.download.url.startsWith('blob:') && fixtureCalls.download.filename==='fixture-2-transcript.pdf' && fixtureCalls.download.saveAs),true);
  pass('Open/download actions use Blob URLs; filename Copy works (native saves stubbed)');
  await page.setViewportSize({width:900,height:940});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  if(process.env.STUDENT_TEST_SCREENSHOT) await page.screenshot({path:process.env.STUDENT_TEST_SCREENSHOT.replace(/\.png$/,'-ready.png'),fullPage:true});
  await page.setViewportSize({width:1180,height:940});
  await page.reload();await page.locator('#phase').filter({hasText:'Sẵn sàng'}).waitFor();
  await page.locator('#pdf-count').filter({hasText:/^4$/}).waitFor();
  pass('PDF history survives workspace reload in its owning profile');
  await worker.evaluate(()=>fixture.badHash=true);
  await page.getByRole('button',{name:'GENERATE PDF',exact:true}).click();
  await page.locator('#error-text').filter({hasText:'PDF_HASH_MISMATCH'}).waitFor();
  assert.equal(await page.locator('#pdf-count').textContent(),'4');
  assert.equal(await page.locator('.pdf-card').count(),2);
  await worker.evaluate(()=>fixture.badHash=false);
  pass('A bad hash in the second PDF discards the whole new pair and preserves old history');
  await worker.evaluate(()=>fixture.singlePdf=true);
  await page.getByRole('button',{name:'GENERATE PDF',exact:true}).click();
  await page.locator('#generation-feedback').filter({hasText:'PDF_PAIR_REQUIRED'}).waitFor();
  assert.equal(await page.locator('#phase').textContent(),'PDF Bridge cần kiểm tra');
  assert.equal(await page.locator('#pdf-count').textContent(),'4');
  assert.equal(await page.locator('.pdf-card').count(),2);
  await worker.evaluate(()=>fixture.singlePdf=false);
  pass('Single-file host response fails visibly beside Generate and never returns ready or saves a partial pair');
  const atomic=await page.evaluate(async()=>{
    const {savePdfPair,listPdfs}=await import('./db.js');
    const ownerId='atomic-fixture',request_id=crypto.randomUUID(),recordId='STU-FIXTURE';
    const files=['transcript','enrollment_verification'].map((kind,file_index)=>({kind,file_index,request_id,filename:`atomic-${file_index}.pdf`,pages:[4,1][file_index],sha256:'0'.repeat(64),byte_count:1,contentType:'application/pdf',blob:new Blob([new Uint8Array([1])],{type:'application/pdf'})}));
    const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('student-workspace-pdfs',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    const write=action=>new Promise((resolve,reject)=>{const tx=db.transaction('pdfs','readwrite');tx.oncomplete=resolve;tx.onerror=tx.onabort=()=>reject(tx.error);action(tx.objectStore('pdfs'));});
    const collisionId=`${request_id}:enrollment_verification`;
    await write(store=>store.add({id:collisionId,ownerId,recordId,createdAt:new Date().toISOString()}));
    let rejected=false;
    try{await savePdfPair(recordId,{request_id,createdAt:new Date().toISOString(),files},ownerId);}catch(e){rejected=e.message==='PDF_STORAGE_ERROR';}
    const rows=await listPdfs(ownerId);
    await write(store=>store.delete(collisionId));db.close();
    return {rejected,onlyExistingRow:rows.length===1 && rows[0].id===collisionId};
  });
  assert.deepEqual(atomic,{rejected:true,onlyExistingRow:true});
  pass('IndexedDB rolls back the first PDF when storing the second PDF fails');
  await worker.evaluate(()=>fixture.failPdf=true);
  await page.getByRole('button',{name:'GENERATE PDF',exact:true}).click();
  await page.locator('#error-title').filter({hasText:'PDF Bridge chưa được cấp quyền'}).waitFor();
  assert.ok((await page.locator('#error-text').textContent()).includes(extensionId));
  assert.equal(await page.getByRole('button',{name:'GENERATE PDF',exact:true}).isEnabled(),true);
  await worker.evaluate(()=>fixture.failPdf=false);
  pass('Unauthorized PDF host error contains extension ID and allows manual retry');
  await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();
  assert.equal(await page.locator('#confirm-dialog').isVisible(),true);
  await page.getByRole('button',{name:'Quay lại',exact:true}).click();assert.equal(await page.locator('#record-id').textContent(),'STU-000001');
  await worker.evaluate(()=>fixture.dropComplete=true);
  await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();
  await page.getByRole('button',{name:'Xóa bộ & nhận bộ tiếp',exact:true}).click();
  await page.locator('#phase').filter({hasText:'Queue Bridge cần kiểm tra'}).waitFor();
  await page.getByRole('button',{name:'Kết nối lại Queue Bridge',exact:true}).click();
  await page.locator('#record-id').filter({hasText:'STU-000002'}).waitFor();
  const operations=await worker.evaluate(()=>fixture.completes);assert.equal(operations.length,2);assert.equal(operations[0],operations[1]);
  assert.equal(await second.locator('#record-id').textContent(),'STU-000002');
  assert.equal(await page.locator('#value-email').textContent(),'test2.learner@usm.edu');
  assert.equal(await page.locator('#email-input').inputValue(),'');
  const persisted=await worker.evaluate(()=>chrome.storage.local.get(null));
  assert.equal(persisted.pending_completion,undefined);assert.equal(JSON.stringify(persisted).includes('Test1'),false);
  assert.equal(await page.locator('#pdf-count').textContent(),'4');assert.equal(await page.locator('#current-pdf-count').textContent(),'0');
  pass('Confirmed Complete retries same operation after lost response, clears fields, retains PDFs');
  await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();await page.keyboard.press('Escape');
  await page.locator('#confirm-dialog').waitFor({state:'hidden'});
  assert.equal(await page.locator('#record-id').textContent(),'STU-000002');assert.equal(await worker.evaluate(()=>fixture.completes.length),2);
  pass('Escape cancels confirmation even after a previous confirmed completion');
  // A collision must clear UI before rekey; second collision must stop.
  const originalClient=await worker.evaluate(async()=> (await chrome.storage.local.get('profile_client_id')).profile_client_id);
  await page.evaluate(()=>{globalThis.fixtureIdentityChanges=0;chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local' && changes.profile_client_id)fixtureIdentityChanges++;});});
  await worker.evaluate(()=>{fixture.collision=1;fixture.collisionAction='complete_and_claim_next';});
  await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();
  await page.getByRole('button',{name:'Xóa bộ & nhận bộ tiếp',exact:true}).click();
  await page.waitForFunction(()=>fixtureIdentityChanges>0);
  await page.locator('#phase').filter({hasText:'Sẵn sàng'}).waitFor();
  const newClient=await worker.evaluate(async()=> (await chrome.storage.local.get('profile_client_id')).profile_client_id);
  assert.notEqual(originalClient,newClient);
  assert.equal(await worker.evaluate(async()=> (await chrome.storage.local.get('pending_completion')).pending_completion),undefined);
  await page.locator('#pdf-count').filter({hasText:/^0$/}).waitFor();
  await worker.evaluate(()=>{fixture.collision=1;fixture.collisionAction='get_or_claim_current';});
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'retry_queue'}));
  await page.locator('#phase').filter({hasText:'Xung đột danh tính'}).waitFor();
  assert.equal(await page.locator('#fields').isVisible(),false);
  assert.equal(await worker.evaluate(async()=> (await chrome.storage.local.get('profile_client_id')).profile_client_id),newClient);
  pass('Identity collision rekeys exactly once; subsequent collision hides data and stops');
  // Recover fixture collision, then model an external edit that invalidates the
  // current assignment. Generate must refresh UI without sending stale fields.
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'retry_queue'}));
  await page.locator('#record-id').filter({hasText:'STU-000002'}).waitFor();
  const requestsBeforeSync=await worker.evaluate(()=>fixture.pdfRequests.length);
  await worker.evaluate(()=>{fixture.current={...fixture.current,record_id:'STU-900001',assignment_token:'fixture-new-source',first_name:'UpdatedFixture'};});
  await page.getByRole('button',{name:'GENERATE PDF',exact:true}).click();
  await page.locator('#record-id').filter({hasText:'STU-900001'}).waitFor();
  await page.locator('#source-feedback').filter({hasText:'kiểm tra thông tin rồi bấm Generate'}).waitFor();
  assert.equal(await worker.evaluate(()=>fixture.pdfRequests.length),requestsBeforeSync);
  assert.equal(await page.locator('#email-input').inputValue(),'');
  assert.equal(await second.locator('#record-id').textContent(),'STU-900001');
  pass('Generate revalidates source assignment and refreshes both tabs without sending stale PDF input');
  // Heartbeat returns only the current record ID; worker claims the right one.
  await worker.evaluate(()=>{
    fixture.current={...fixture.current,record_id:'STU-900002',assignment_token:'fixture-newer-source'};
    fixture.includeHeartbeatCurrent=true;
  });
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'get_state'}));
  await page.locator('#record-id').filter({hasText:'STU-900002'}).waitFor();
  assert.equal(await worker.evaluate(()=>fixture.pdfRequests.length),requestsBeforeSync);
  pass('Heartbeat detects source-invalidated assignment and claims shared current state without generating PDFs');
  const indexBeforeReassign=await worker.evaluate(()=>fixture.index);
  await worker.evaluate(()=>fixture.reassignComplete=true);
  await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();
  await page.getByRole('button',{name:'Xóa bộ & nhận bộ tiếp',exact:true}).click();
  await page.locator('#record-id').filter({hasText:'STU-900003'}).waitFor();
  await page.locator('#source-feedback').filter({hasText:'không xóa bộ mới'}).waitFor();
  assert.equal(await worker.evaluate(()=>fixture.index),indexBeforeReassign);
  assert.equal(await worker.evaluate(async()=> (await chrome.storage.local.get('pending_completion')).pending_completion),undefined);
  pass('Revoked completion clears its pending operation and shows refreshed record without deleting a new source record');
  await worker.evaluate(()=>fixture.completeError='ASSIGNMENT_MISMATCH');
  await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();
  await page.getByRole('button',{name:'Xóa bộ & nhận bộ tiếp',exact:true}).click();
  await page.locator('#source-feedback').filter({hasText:'không xóa thêm bộ nào'}).waitFor();
  assert.equal(await worker.evaluate(()=>fixture.index),indexBeforeReassign);
  assert.equal(await worker.evaluate(async()=> (await chrome.storage.local.get('pending_completion')).pending_completion),undefined);
  pass('Legacy revoked capability does not trap pending completion or delete the newly assigned record');
  await worker.evaluate(()=>{fixture.current={record_id:'STU-000002',assignment_token:'fixture-token-1',school:'Fixture University',first_name:'Test2',last_name:'Learner',birth_month:'1',birth_day:'15',birth_year:'2003'};});
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'retry_queue'}));
  for(const id of ['STU-000002','STU-000003']) {
    await page.locator('#record-id').filter({hasText:id}).waitFor();
    await page.getByRole('button',{name:'HOÀN TẤT BỘ HIỆN TẠI',exact:true}).click();
    await page.getByRole('button',{name:'Xóa bộ & nhận bộ tiếp',exact:true}).click();
  }
  await page.getByRole('heading',{name:'Đã hết dữ liệu',exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'GENERATE PDF',exact:true}).isDisabled(),true);
  pass('Empty state disables Generate after last completion');
  await worker.evaluate(()=>{fixture.index=0;fixture.current=null;fixture.sourceSynced=true;});
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'get_state'}));
  await page.locator('#record-id').filter({hasText:'STU-000001'}).waitFor();
  await worker.evaluate(()=>{fixture.index=3;fixture.current=null;fixture.sourceSynced=false;});
  await page.evaluate(()=>chrome.runtime.sendMessage({type:'get_state'}));
  await page.getByRole('heading',{name:'Đã hết dữ liệu',exact:true}).waitFor();
  pass('Source refill resumes an empty workspace on heartbeat; source emptied again shows empty state');
  await page.setViewportSize({width:900,height:900});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.reload();await page.getByRole('heading',{name:'Đã hết dữ liệu',exact:true}).waitFor();
  assert.equal(await page.locator('#pdf-count').textContent(),'0');
  pass('900px layout has no overflow; changed identity does not expose old profile PDFs');
  assert.equal(logs.length,0);
  pass('No console output or page errors; no student fields/base64 logged');
  if(process.env.STUDENT_TEST_SCREENSHOT){await mkdir(path.dirname(process.env.STUDENT_TEST_SCREENSHOT),{recursive:true});await page.screenshot({path:process.env.STUDENT_TEST_SCREENSHOT,fullPage:true});}
  if(process.env.STUDENT_TEST_REPORT) await writeFile(process.env.STUDENT_TEST_REPORT,JSON.stringify({extensionId,chromium:context.browser()?.version(),tests:results},null,2));
} finally {
  await context?.close();await rm(temp,{recursive:true,force:true});
}
