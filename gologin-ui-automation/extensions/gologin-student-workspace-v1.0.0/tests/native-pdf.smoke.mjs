// Opt-in black-box check. Never opens, parses or saves PDF contents. The real
// PDF host may produce files through its own process; this test does not read
// its filesystem/configuration. Queue traffic uses synthetic records only.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
if(process.env.RUN_NATIVE_PDF_SMOKE!=='1')throw new Error('Set RUN_NATIVE_PDF_SMOKE=1 to explicitly call the real PDF host.');
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=fileURLToPath(new URL('../',import.meta.url));
const temp=await mkdtemp(path.join(os.tmpdir(),'student-native-pdf-smoke-'));
let context;
try{
  context=await chromium.launchPersistentContext(temp,{executablePath:process.env.CHROMIUM_PATH || undefined,headless:true,
    args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`]});
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker',{timeout:15000});
  const extensionId=new URL(worker.url()).host;assert.equal(extensionId,'lobomkiobipjkcmlmnafkdlpmidlhmmk');
  await worker.evaluate(()=>{
    const native=chrome.runtime.connectNative.bind(chrome.runtime);
    const event=()=>{const listeners=[];return {addListener:f=>listeners.push(f),emit:m=>listeners.forEach(f=>f(m))};};
    globalThis.smoke={pdfRequests:0};
    chrome.runtime.connectNative=host=>{
      if(host==='com.local.document_bridge'){
        const port=native(host),post=port.postMessage.bind(port);
        port.postMessage=message=>{smoke.pdfRequests++;smoke.emailSentUnchanged=message.input.email==='Example.Student+Smoke@Example.COM';post(message);};return port;
      }
      if(host!=='com.local.student_queue_bridge')throw new Error('UNEXPECTED_TEST_HOST');
      const port={onMessage:event(),onDisconnect:event(),disconnect(){},postMessage:message=>{
        if(!['heartbeat','get_or_claim_current'].includes(message.action))throw new Error('NO_COMPLETION_IN_SMOKE');
        queueMicrotask(()=>port.onMessage.emit({request_id:message.request_id,ok:true,status:'ready',record:{
          record_id:'STU-999999',assignment_token:'synthetic-smoke-only',school:'University of Southern Mississippi',
          first_name:'Example',last_name:'Student',birth_month:'1',birth_day:'15',birth_year:'2003'}}));
      }};return port;
    };
  });
  const page=await context.newPage();let consoleMessages=0,pageErrors=0;
  page.on('console',()=>consoleMessages++);page.on('pageerror',()=>pageErrors++);
  await page.goto(`chrome-extension://${extensionId}/workspace.html`);
  await page.locator('#phase').filter({hasText:'Sẵn sàng'}).waitFor();
  assert.equal(await page.locator('#generate').isEnabled(),true);
  await page.getByRole('button',{name:'Sửa email',exact:true}).click();
  await page.locator('#email-input').fill('Example.Student+Smoke@Example.COM');
  await page.getByRole('button',{name:'Áp dụng email',exact:true}).click();
  await page.locator('#email-editor').waitFor({state:'hidden'});
  await page.locator('#generate').click();
  await page.waitForFunction(()=>document.querySelector('#phase')?.textContent==='PDF Bridge cần kiểm tra' ||
    (document.querySelector('#phase')?.textContent==='Sẵn sàng' && document.querySelectorAll('.pdf-card').length===2),{},{timeout:190000});
  // Only whitelisted, non-PII verification booleans leave the browser.
  const report=await page.evaluate(async()=>{
    const response=await chrome.runtime.sendMessage({type:'get_state'}),s=response.state;
    if(s.error)return {ok:false,error:s.error};
    const {listPdfs}=await import('./db.js');const rows=await listPdfs(s.profileClientId);
    return {ok:rows.length===2,count:rows.length,kinds:rows.map(r=>r.kind),pagesDeclaredByHost:rows.map(r=>r.pages),
      byteCountsMatch:rows.every(r=>r.byte_count===r.blob.size && r.blob.type==='application/pdf'),
      hashesValidated:rows.every(r=>/^[a-f0-9]{64}$/.test(r.sha256)),
      sameRequest:rows.length===2 && rows[0].request_id===rows[1].request_id,
      sameRecord:rows.length===2 && rows.every(r=>r.recordId===s.record.record_id),
      differentNames:rows.length===2 && rows[0].fileName!==rows[1].fileName,
      visibleCards:document.querySelectorAll('.pdf-card').length,contentConsistency:'not_inspected_black_box_boundary'};
  });
  Object.assign(report,{extensionId,pdfRequests:await worker.evaluate(()=>smoke.pdfRequests),emailSentUnchanged:await worker.evaluate(()=>smoke.emailSentUnchanged),consoleMessages,pageErrors});
  if(process.env.NATIVE_SMOKE_REPORT)await writeFile(process.env.NATIVE_SMOKE_REPORT,JSON.stringify(report,null,2));
  process.stdout.write(`${JSON.stringify(report,null,2)}\n`);
  assert.equal(report.ok,true,'Native PDF pair did not complete (safe report above).');
  assert.deepEqual(report.kinds,['transcript','enrollment_verification']);assert.deepEqual(report.pagesDeclaredByHost,[4,1]);
  for(const key of ['byteCountsMatch','hashesValidated','sameRequest','sameRecord','differentNames'])assert.equal(report[key],true,key);
  assert.equal(report.pdfRequests,1);assert.equal(report.visibleCards,2);assert.equal(report.consoleMessages,0);assert.equal(report.pageErrors,0);
  assert.equal(report.emailSentUnchanged,true);
}finally{
  await context?.close();
  const resolved=path.resolve(temp);
  if(path.dirname(resolved)!==path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('student-native-pdf-smoke-'))throw new Error('UNSAFE_TEST_CLEANUP');
  await rm(resolved,{recursive:true,force:true});
}
