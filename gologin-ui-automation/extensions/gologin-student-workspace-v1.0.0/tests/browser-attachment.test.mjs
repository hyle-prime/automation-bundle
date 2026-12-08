// Isolated profile and synthetic website/transport bytes only. No live PDF host.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=fileURLToPath(new URL('../',import.meta.url));
const temporary=await mkdtemp(path.join(os.tmpdir(),'student-attachment-test-'));
let context,panel,website;
const pass=name=>process.stdout.write(`PASS ${name}\n`);
async function attachPanel(cdp,targetId){
  const {sessionId}=await cdp.send('Target.attachToTarget',{targetId,flatten:false});
  let next=0;const pending=new Map();
  cdp.on('Target.receivedMessageFromTarget',event=>{
    if(event.sessionId!==sessionId)return;
    const message=JSON.parse(event.message),p=pending.get(message.id);if(!p)return;
    pending.delete(message.id);clearTimeout(p.timer);
    if(message.error)p.reject(new Error(message.error.message));else p.resolve(message.result);
  });
  const send=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++next,timer=setTimeout(()=>{pending.delete(id);reject(new Error('Panel CDP timeout'));},10000);
    pending.set(id,{resolve,reject,timer});
    cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})}).catch(reject);
  });
  const evaluate=async expression=>{
    const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(r.exceptionDetails)throw new Error(r.exceptionDetails.text);return r.result.value;
  };
  const wait=async expression=>{
    const end=Date.now()+10000;
    while(Date.now()<end){if(await evaluate(expression))return;await new Promise(resolve=>setTimeout(resolve,25));}
    throw new Error('Panel condition not reached');
  };
  const click=async selector=>{
    const rect=await evaluate(`(()=>{const nodes=document.querySelectorAll(${JSON.stringify(selector)});if(nodes.length!==1||nodes[0].disabled)throw Error('Control not unique/enabled');nodes[0].scrollIntoView({block:'center'});const r=nodes[0].getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height};})()`);
    assert.ok(rect.width>0 && rect.height>0);
    await send('Input.dispatchMouseEvent',{type:'mousePressed',x:rect.x,y:rect.y,button:'left',clickCount:1});
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:rect.x,y:rect.y,button:'left',clickCount:1});
  };
  return {send,evaluate,wait,click};
}
const fixtureHtml=`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Owned upload fixture</title><style>body{font:16px Arial;margin:30px}.zone{border:2px dashed #456;width:360px;height:150px;margin:20px 0;padding:20px}label{display:block;margin:20px 0;padding:12px;background:#ddd;width:350px}input{display:block}</style></head><body><h1>Owned upload fixture</h1><div id="drop" class="zone">Fixture drop target</div><label for="upload">Fixture PDF input</label><input id="upload" type="file" accept="application/pdf"><label for="other">Wrong file type</label><input id="other" type="file" accept="image/png"><script>globalThis.fixtureEvents=[];document.getElementById('drop').addEventListener('dragover',e=>{e.preventDefault();e.dataTransfer.dropEffect='copy';});document.getElementById('drop').addEventListener('drop',e=>{e.preventDefault();globalThis.fixtureDropped=Array.from(e.dataTransfer.files).map(f=>({name:f.name,size:f.size,type:f.type}));});document.getElementById('upload').addEventListener('input',()=>fixtureEvents.push('input'));document.getElementById('upload').addEventListener('change',()=>fixtureEvents.push('change'));</script></body></html>`;
try{
  context=await chromium.launchPersistentContext(temporary,{executablePath:process.env.CHROMIUM_PATH || undefined,headless:true,args:['--enable-unsafe-extension-debugging',`--disable-extensions-except=${root}`,`--load-extension=${root}`],viewport:{width:1250,height:950}});
  const multiFixtureHtml=fixtureHtml.replace('</body>','<label for="upload-many">Fixture multiple PDFs</label><input id="upload-many" type="file" accept=".pdf" multiple><script>globalThis.fixtureMultiEvents=[];for(const type of ["input","change"])document.getElementById("upload-many").addEventListener(type,()=>fixtureMultiEvents.push(type));</script></body>');
  await context.route('https://student-workspace-fixture.invalid/**',route=>route.fulfill({contentType:'text/html',body:multiFixtureHtml}));
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId=new URL(worker.url()).host;
  assert.equal(extensionId,'lobomkiobipjkcmlmnafkdlpmidlhmmk');
  await worker.evaluate(()=>{
    const event=()=>{const listeners=[];return {addListener:f=>listeners.push(f),emit:m=>listeners.forEach(f=>f(m))};};
    globalThis.fixtureClaims=0;
    chrome.runtime.connectNative=name=>{
      const port={onMessage:event(),onDisconnect:event(),disconnect(){port.onDisconnect.emit();},postMessage(message){queueMicrotask(()=>{
        if(name!=='com.local.student_queue_bridge')throw new Error('Unexpected live PDF request');
        if(message.action==='get_or_claim_current')fixtureClaims++;
        port.onMessage.emit({request_id:message.request_id,ok:true,status:message.action==='heartbeat'?'alive':'ready',record:message.action==='heartbeat'?undefined:{record_id:'STU-000001',assignment_token:'fixture-only',school:'Fixture School',first_name:'Test',last_name:'Learner',birth_month:'1',birth_day:'15',birth_year:'2003'}});
      });}};return port;
    };
  });
  website=context.pages()[0];await website.goto('https://student-workspace-fixture.invalid/upload');
  const cdp=await context.browser().newBrowserCDPSession();
  const tabs=await cdp.send('Target.getTargets',{filter:[{type:'tab',exclude:false},{exclude:true}]});
  const tab=tabs.targetInfos.find(t=>t.url===website.url());assert.ok(tab);
  await worker.evaluate(()=>chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:false}));
  await cdp.send('Extensions.triggerAction',{id:extensionId,targetId:tab.targetId});
  let panelTarget;const targetDeadline=Date.now()+10000;
  while(!panelTarget && Date.now()<targetDeadline){
    const targets=await cdp.send('Target.getTargets',{filter:[{exclude:false}]});
    panelTarget=targets.targetInfos.find(t=>t.type==='page' && t.url.includes('view=sidepanel'));
    if(!panelTarget)await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.ok(panelTarget,'Native side panel target must exist');
  panel=await attachPanel(cdp,panelTarget.targetId);
  await panel.wait(`document.querySelector('#phase')?.textContent==='Sẵn sàng'`);
  assert.equal(website.url(),'https://student-workspace-fixture.invalid/upload');
  assert.equal(context.pages().filter(p=>p.url()===`chrome-extension://${extensionId}/workspace.html`).length,0);
  pass('Toolbar action opens native side panel without a workspace tab or website navigation');
  for(let i=0;i<2;i++)await cdp.send('Extensions.triggerAction',{id:extensionId,targetId:tab.targetId});
  assert.equal(await worker.evaluate(()=>fixtureClaims),1);
  assert.equal(context.pages().filter(p=>p.url()===`chrome-extension://${extensionId}/workspace.html`).length,0);
  pass('Repeated toolbar clicks preserve one shared assignment and do not create workspace tabs');
  // Seed only arbitrary opaque bytes in the isolated test profile. Never a PDF.
  const fixtureId=await panel.evaluate(`(async()=>{const {savePdf}=await import('./db.js');const owner=(await chrome.storage.local.get('profile_client_id')).profile_client_id;return await savePdf('STU-000001',{fileName:'fixture-opaque.pdf',blob:new Blob([new Uint8Array([0,255,17,9,22,38,99,12])],{type:'application/pdf'}),sha256:'fixture',createdAt:new Date().toISOString()},owner);})()`);
  await panel.evaluate(`chrome.runtime.sendMessage({type:'retry_queue'})`);
  await panel.wait(`document.querySelectorAll('.place-file').length===1`);
  for(const width of [320,400]){
    await panel.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    assert.equal(await panel.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  }
  pass('Side panel at 320px and 400px renders fields and PDF actions without overflow');
  const logs=[];website.on('console',m=>logs.push(m.type()));website.on('pageerror',()=>logs.push('pageerror'));
  await website.evaluate(()=>{
    const style=document.createElement('style');style.textContent='#gologin-student-file-helper{display:none!important;visibility:hidden!important;opacity:0!important}';document.head.append(style);
    const overlay=document.createElement('div');overlay.id='fixture-cover';Object.assign(overlay.style,{position:'fixed',inset:'0',zIndex:'2147483647',background:'white'});document.body.append(overlay);
  });
  await panel.click('.place-file');
  const helper=website.locator('#gologin-student-file-helper');
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).waitFor();
  assert.equal(await helper.locator('.file').getAttribute('draggable'),'false');
  assert.equal(website.url(),'https://student-workspace-fixture.invalid/upload');
  pass('Panel transfers owned Blob as File to a helper on the active website');
  assert.equal(await helper.evaluate(host=>{
    const rect=host.getBoundingClientRect();return host.matches(':popover-open') && document.elementFromPoint(rect.left+20,rect.top+20)===host;
  }),true);
  pass('Helper remains visible above page CSS and a maximum-z-index overlay');
  await website.locator('#fixture-cover').evaluate(node=>node.remove());
  // A real pointer experiment in Chromium 149 stripped a script-created File
  // from drag data at drop. The product must use actual input assignment rather
  // than claim a synthetic drag event proves native drag compatibility.
  await website.evaluate(()=>{
    const host=document.getElementById('gologin-student-file-helper');
    host.shadowRoot.querySelector('button:not(.close)').click();
    document.getElementById('upload').click();
  });
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length),0);
  pass('Untrusted website clicks cannot activate attachment or select a file');
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.evaluate(()=>document.getElementById('upload').click());
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length),0);
  await website.getByText('Wrong file type',{exact:true}).click();
  assert.equal(await website.locator('#other').evaluate(input=>input.files.length),0);
  await helper.locator('.status').filter({hasText:'không chấp nhận PDF'}).waitFor();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length===1 && input.files[0].name==='fixture-opaque.pdf' && input.files[0].size===8),true);
  assert.deepEqual(await website.evaluate(()=>fixtureEvents),['input','change']);
  pass('Choose-input fallback respects accept and dispatches input/change exactly once');
  await panel.click('.place-file');
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  await helper.locator('.status').filter({hasText:'đã có file'}).waitFor();
  assert.deepEqual(await website.evaluate(()=>fixtureEvents),['input','change']);
  pass('Existing selection is preserved instead of overwritten');
  await website.keyboard.press('Escape');await helper.waitFor({state:'detached'});
  pass('Escape disposes the page helper and its transient file cache');
  await website.locator('#upload').evaluate(input=>{input.value='';});
  await panel.click('.place-file');
  await helper.locator('.file').focus();await website.keyboard.press('Enter');
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length===1 && input.files[0].size===8),true);
  pass('Keyboard Enter on the helper starts explicit input selection');
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();await helper.waitFor({state:'detached'});
  pass('Close button removes the page helper after attachment');
  await website.locator('#upload').evaluate(input=>{input.value='';});
  await panel.evaluate(`(async()=>{const {savePdf}=await import('./db.js');const owner=(await chrome.storage.local.get('profile_client_id')).profile_client_id;await savePdf('STU-000001',{fileName:'fixture-chunks.pdf',blob:new Blob([new Uint8Array(450000).fill(17)],{type:'application/pdf'}),createdAt:new Date().toISOString()},owner);return await chrome.runtime.sendMessage({type:'retry_queue'});})()`);
  await panel.wait(`document.querySelector('.pdf-card h3')?.textContent==='fixture-chunks.pdf'`);
  await panel.click('.place-file');
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).waitFor();
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length===1 && input.files[0].size===450000),true);
  pass('Real multi-chunk attachment preserves the opaque file size');
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  await website.locator('#upload').evaluate(input=>{input.value='';});
  await worker.evaluate(()=>{
    globalThis.fixtureOriginalSend=chrome.tabs.sendMessage;
    chrome.tabs.sendMessage=async()=>{throw new Error('Fixture missing receiver');};
  });
  await panel.click('.place-file');
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files[0]?.size===450000),true);
  await worker.evaluate(()=>chrome.tabs.sendMessage=fixtureOriginalSend);
  pass('Exact-document script fallback attaches when extension message delivery is unavailable');
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  await website.locator('#upload').evaluate(input=>{input.value='';});
  await worker.evaluate(()=>{
    let dropped=false;
    chrome.tabs.sendMessage=async(...args)=>{
      const response=await fixtureOriginalSend(...args);
      if(!dropped && args[1].kind==='chunk'){dropped=true;return undefined;}
      return response;
    };
  });
  await panel.click('.place-file');
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files[0]?.size===450000),true);
  await worker.evaluate(()=>chrome.tabs.sendMessage=fixtureOriginalSend);
  pass('Lost chunk acknowledgement is replayed once without duplicated file bytes');
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  await worker.evaluate(()=>{
    globalThis.fixtureOriginalExecute=chrome.scripting.executeScript;
    chrome.scripting.executeScript=async()=>{throw new Error('Fixture denied permission');};
  });
  await panel.click('.place-file');
  await panel.wait(`document.querySelector('.pdf-card .attachment-feedback')?.textContent.includes('ATTACH_PERMISSION_REQUIRED')`);
  assert.equal(await panel.evaluate(`(()=>{const r=document.querySelector('.pdf-card .attachment-feedback').getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight && !document.querySelector('.place-file').disabled;})()`),true);
  pass('Attachment error code and recovery instructions appear beside the clicked button while scrolled down');
  await worker.evaluate(()=>chrome.scripting.executeScript=fixtureOriginalExecute);
  const denied=await panel.evaluate(`(async()=>{const {savePdf}=await import('./db.js');const id=await savePdf('STU-OTHER',{fileName:'other.pdf',blob:new Blob([new Uint8Array([1])]),createdAt:new Date().toISOString()},'other-owner');const w=await chrome.windows.getCurrent();return await chrome.runtime.sendMessage({type:'place_pdf',pdfId:id,windowId:w.id});})()`);
  assert.equal(denied.ok,false);assert.equal(denied.error,'PDF_NOT_FOUND');
  pass('A PDF owned by another client cannot be placed on the website');
  const downloads=await panel.evaluate(`(()=>{globalThis.downloadFixture={calls:[],shows:[]};chrome.downloads.download=async options=>{downloadFixture.calls.push(options);return 94712;};chrome.downloads.search=async()=>[{state:'complete'}];chrome.downloads.show=id=>downloadFixture.shows.push(id);return true;})()`);
  const revealSelector=await panel.evaluate(`(()=>{const buttons=[...document.querySelectorAll('.pdf-actions button')];const button=buttons.find(b=>b.textContent==='Lưu & mở thư mục');if(!button)throw Error('Missing reveal action');button.id='fixture-reveal-control';return '#fixture-reveal-control';})()`);
  await panel.click(revealSelector);
  await panel.wait(`downloadFixture.shows.length===1`);
  assert.equal(await panel.evaluate(`downloadFixture.calls.length===1 && downloadFixture.calls[0].saveAs===true && downloadFixture.calls[0].url.startsWith('blob:') && downloadFixture.shows[0]===94712`),true);
  pass('Save-and-reveal requests a user-chosen download then reveals that completed download (OS stubbed)');
  // Seed two opaque blobs of different sizes; no generated/read PDF contents.
  const pairIds=await panel.evaluate(`(async()=>{const {savePdfPair}=await import('./db.js');const owner=(await chrome.storage.local.get('profile_client_id')).profile_client_id;const request_id=crypto.randomUUID();const files=['transcript','enrollment_verification'].map((kind,file_index)=>{const size=file_index?120000:400000;return {kind,file_index,request_id,filename:'fixture-'+kind+'.pdf',contentType:'application/pdf',pages:[4,1][file_index],sha256:'0'.repeat(64),byte_count:size,blob:new Blob([new Uint8Array(size).fill(file_index+10)],{type:'application/pdf'})};});const ids=await savePdfPair('STU-000001',{request_id,createdAt:new Date().toISOString(),files},owner);await chrome.runtime.sendMessage({type:'retry_queue'});return ids;})()`);
  await panel.wait(`document.querySelectorAll('.pdf-card').length===2 && document.querySelectorAll('.pdf-select:checked').length===2`);
  assert.equal(await panel.evaluate(`document.getElementById('place-selected').textContent.includes('(2)') && !document.getElementById('place-selected').disabled`),true);
  for(const width of [320,400]){await panel.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});assert.equal(await panel.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);}
  pass('Latest pair defaults to both selected; group upload controls fit 320px and 400px');
  await panel.click('.pdf-card[data-kind="enrollment_verification"] .pdf-select');
  await website.locator('#upload').evaluate(input=>{input.value='';});await website.evaluate(()=>{fixtureEvents=[];});
  await panel.click('#place-selected');await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length===1 && input.files[0].name==='fixture-transcript.pdf' && input.files[0].size===400000),true);
  assert.deepEqual(await website.evaluate(()=>fixtureEvents),['input','change']);
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  pass('Choose Transcript alone through the grouped action and attach with one input/change pair');
  await panel.click('.pdf-card[data-kind="transcript"] .pdf-select');
  assert.equal(await panel.evaluate(`document.getElementById('place-selected').disabled && document.querySelectorAll('.pdf-select:checked').length===0`),true);
  await panel.evaluate(`document.querySelector('.pdf-card[data-kind="enrollment_verification"] .pdf-select').focus()`);
  await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32});
  await panel.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
  await panel.wait(`document.querySelectorAll('.pdf-select:checked').length===1 && !document.getElementById('place-selected').disabled`);
  await website.locator('#upload').evaluate(input=>{input.value='';});await website.evaluate(()=>{fixtureEvents=[];});
  await panel.click('#place-selected');await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length===1 && input.files[0].name==='fixture-enrollment_verification.pdf' && input.files[0].size===120000),true);
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  pass('No selection disables upload; keyboard Space selects Enrollment alone');
  await panel.click('.pdf-card[data-kind="transcript"] .pdf-select');
  await website.locator('#upload').evaluate(input=>{input.value='';});await website.evaluate(()=>{fixtureEvents=[];fixtureMultiEvents=[];});
  await panel.click('#place-selected');
  assert.equal(await helper.locator('.file').evaluate(node=>node.textContent.includes('fixture-transcript.pdf') && node.textContent.includes('fixture-enrollment_verification.pdf')),true);
  await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture PDF input',{exact:true}).click();
  await helper.locator('.status').filter({hasText:'chỉ nhận 1 file'}).waitFor();
  assert.equal(await website.locator('#upload').evaluate(input=>input.files.length),0);assert.deepEqual(await website.evaluate(()=>fixtureEvents),[]);
  pass('Two selected PDFs are refused by a single-file input without inserting or firing events');
  await website.getByText('Fixture multiple PDFs',{exact:true}).click();
  assert.deepEqual(await website.locator('#upload-many').evaluate(input=>Array.from(input.files,file=>({name:file.name,size:file.size,type:file.type}))),[
    {name:'fixture-transcript.pdf',size:400000,type:'application/pdf'},
    {name:'fixture-enrollment_verification.pdf',size:120000,type:'application/pdf'}]);
  assert.deepEqual(await website.evaluate(()=>fixtureMultiEvents),['input','change']);
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  pass('Both PDFs arrive in one FileList with exactly one input/change pair and one website click');
  await panel.click('#place-selected');await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture multiple PDFs',{exact:true}).click();
  await helper.locator('.status').filter({hasText:'đã có file'}).waitFor();assert.deepEqual(await website.evaluate(()=>fixtureMultiEvents),['input','change']);
  await website.keyboard.press('Escape');await helper.waitFor({state:'detached'});
  pass('Grouped attachment preserves existing files and Escape clears the entire helper');
  await website.locator('#upload-many').evaluate(input=>{input.value='';});await website.evaluate(()=>{fixtureMultiEvents=[];});
  await worker.evaluate(()=>{chrome.tabs.sendMessage=async(...args)=>args[1].kind==='chunk' && args[1].file_index===1?{ok:false,error:'ATTACH_CHUNK_REJECTED'}:fixtureOriginalSend(...args);});
  await panel.click('#place-selected');await panel.wait(`document.getElementById('selected-attachment-feedback').textContent.includes('ATTACH_CHUNK_REJECTED') && !document.getElementById('place-selected').disabled`);
  await helper.waitFor({state:'detached'});assert.equal(await website.locator('#upload-many').evaluate(input=>input.files.length),0);
  assert.deepEqual(await website.evaluate(()=>fixtureMultiEvents),[]);await worker.evaluate(()=>chrome.tabs.sendMessage=fixtureOriginalSend);
  pass('An interrupted second file cancels both; no partial input is attached and grouped retry remains available');
  await worker.evaluate(()=>{let dropped=false;chrome.tabs.sendMessage=async(...args)=>{const reply=await fixtureOriginalSend(...args);if(!dropped && args[1].kind==='chunk' && args[1].file_index===1){dropped=true;return undefined;}return reply;};});
  await panel.click('#place-selected');await helper.getByRole('button',{name:'Chọn ô tải lên',exact:true}).click();
  await website.getByText('Fixture multiple PDFs',{exact:true}).click();assert.deepEqual(await website.locator('#upload-many').evaluate(input=>Array.from(input.files,file=>file.size)),[400000,120000]);
  await worker.evaluate(()=>chrome.tabs.sendMessage=fixtureOriginalSend);await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  pass('Second-file acknowledgement fallback preserves both streams without duplication');
  await worker.evaluate(()=>{
    let held=false;
    globalThis.fixtureTransferHeld=new Promise(resolve=>globalThis.fixtureMarkHeld=resolve);
    chrome.tabs.sendMessage=async(...args)=>{
      if(!held && args[1].kind==='chunk'){held=true;await new Promise(resolve=>{globalThis.fixtureReleaseTransfer=resolve;fixtureMarkHeld();});}
      return fixtureOriginalSend(...args);
    };
  });
  await panel.click('#place-selected');
  await panel.wait(`document.getElementById('place-selected').disabled && document.getElementById('generate').disabled && document.getElementById('complete').disabled && Array.from(document.querySelectorAll('.pdf-select')).every(c=>c.disabled)`);
  const duplicate=await panel.evaluate(`(async()=>{const w=await chrome.windows.getCurrent();return await chrome.runtime.sendMessage({type:'place_pdfs',pdfIds:${JSON.stringify(pairIds)},windowId:w.id});})()`);
  assert.equal(duplicate.ok,false);assert.equal(duplicate.error,'BUSY');
  await worker.evaluate(()=>Promise.race([fixtureTransferHeld,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Fixture chunk not reached')),5000))]));
  await worker.evaluate(()=>fixtureReleaseTransfer());
  await panel.wait(`!document.getElementById('place-selected').disabled && document.getElementById('selected-attachment-feedback').textContent.includes('Đã đưa 2 file')`);
  await worker.evaluate(()=>chrome.tabs.sendMessage=fixtureOriginalSend);
  await helper.getByRole('button',{name:'Đóng thẻ PDF',exact:true}).click();
  pass('Group transfer locks selection/Generate/Complete and rejects overlapping requests across views');
  const mixed=await panel.evaluate(`(async()=>{const w=await chrome.windows.getCurrent();return await chrome.runtime.sendMessage({type:'place_pdfs',pdfIds:${JSON.stringify([fixtureId,pairIds[0]])},windowId:w.id});})()`);
  assert.equal(mixed.ok,false);assert.equal(mixed.error,'ATTACH_SELECTION_INVALID');assert.equal(await helper.count(),0);
  await panel.click('#toggle-history');await panel.wait(`document.querySelectorAll('.pdf-card').length===4`);
  await panel.evaluate(`document.querySelector(${JSON.stringify(`[data-pdf-id="${fixtureId}"] .pdf-select`)}).id='fixture-old-checkbox'`);
  await panel.click('#fixture-old-checkbox');assert.equal(await panel.evaluate(`document.querySelectorAll('.pdf-select:checked').length`),1);
  pass('Mixed requests are rejected by the worker; choosing an older file clears another request selection');
  assert.equal(logs.length,0);pass('Attachment journey emits no console output or page errors');
  if(process.env.STUDENT_TEST_SCREENSHOT){const r=await panel.send('Page.captureScreenshot',{format:'png'});await writeFile(process.env.STUDENT_TEST_SCREENSHOT.replace(/\.png$/,'-sidepanel.png'),Buffer.from(r.data,'base64'));}
}catch(error){
  if(panel)process.stdout.write(JSON.stringify({panelNotice:await panel.evaluate(`document.getElementById('notice')?.textContent`),websiteHelperCount:await website.locator('#gologin-student-file-helper').count()})+'\n');
  throw error;
}finally{await context?.close();await rm(temporary,{recursive:true,force:true});}
