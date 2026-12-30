import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from 'esbuild';
import { chromium, type Frame } from 'playwright';

const base = 'extensions/chatgpt-login-helper/';
const verificationId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const programId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const formUrl = `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}`;
const record = { schoolName: 'Uni',firstName: 'Li',lastName: 'Xu',birthMonth: 3,birthDay: 12,birthYear: 2001,email: 'a@b.co' };
const fixture = `
import React,{useState} from 'react'; import {createRoot} from 'react-dom/client'; import {flushSync} from 'react-dom';
function App() {
 const [values,setValues]=useState({}); const [school,setSchool]=useState(false); const [month,setMonth]=useState(false); const [selected,setSelected]=useState(false);
 const [schoolKey,setSchoolKey]=useState(0); const [remounted,setRemounted]=useState(false);
 window.fixtureFreshForm=()=>flushSync(()=>{setValues({});setSchool(false);setMonth(false);setSelected(false);setRemounted(false);setSchoolKey(previous=>previous+1);});
 const change=(id,value)=>setValues(previous=>({...previous,[id]:value}));
 const field=id=>React.createElement('input',{id,key:id==='sid-college-name'?id+schoolKey:id,ref:element=>{if(element&&id==='sid-college-name'&&remounted&&window.fixtureRemountMode==='formless_preserved'&&!window.fixtureReplacementSchool){window.fixtureReplacementSchool=element;window.fixtureReplacementValue=element.value;}},disabled:id==='sid-college-name'&&remounted&&window.fixtureRemountMode==='disabled',type:id==='sid-email'?'email':id.includes('day')||id.includes('year')?'number':'text',value:values[id]||'',
 onChange:e=>{change(id,e.target.value);if(id==='sid-college-name'){setSchool(true);if(window.fixtureFormRun===2&&!remounted&&window.fixtureRemountMode!=='beforeinput'&&e.target.value.length===2){window.fixtureOriginalSchool=e.target;window.fixturePartialValue=e.target.value;setRemounted(true);setSchoolKey(previous=>previous+1);if(window.fixtureRemountMode==='mismatched')change(id,'');}}if(id==='sid-birthdate__month')setMonth(true);},
 onClick:()=>{if(id==='sid-birthdate__month')setMonth(true);},
 onBlur:()=>{if(id==='sid-birthdate__month')setMonth(false);}});
 return React.createElement(window.fixtureRemountMode==='formless_preserved'?'div':'form',{key:remounted&&window.fixtureRemountMode==='wrong_form'?'replacement':'original',onSubmit:e=>{e.preventDefault();window.fixtureSubmits++;}},
 selected&&React.createElement('div',{className:'sid-college-name-id'},React.createElement('span',{className:'sid-selected-org__name'},'Uni')),
 ['sid-college-name','sid-birthdate__month','sid-first-name','sid-last-name','sid-birthdate-day','sid-birthdate-year','sid-email'].filter(id=>id!=='sid-college-name'||!selected).map(field),
 remounted&&window.fixtureRemountMode==='ambiguous'&&React.createElement('input',{id:'sid-college-name',value:values['sid-college-name']||'',readOnly:true}),
 remounted&&window.fixtureRemountMode==='covered'&&React.createElement('div',{style:{position:'fixed',inset:0,zIndex:999999,background:'white'}}),
 school&&!selected&&React.createElement('div',{id:'sid-college-name-menu'},React.createElement('div',{role:'option',id:'school-option',onClick:()=>{setSelected(true);setSchool(false);}},React.createElement('span',{className:'sid-organization-list__name'},'Uni'))),
 month&&React.createElement('div',{id:'sid-birthdate__month-menu'},React.createElement('div',{role:'option',id:'month-option',onMouseDown:e=>e.preventDefault(),onClick:()=>{change('sid-birthdate__month','March');setMonth(false);}},'March')),
 React.createElement('button',{type:'submit',id:'sid-submit-wrapper__collect-info'},'Submit'));
}
createRoot(document.getElementById('root')).render(React.createElement(App));`;

test('verification fill uses trusted browser input, preserves order and randomized cadence in top and embedded frames', { timeout: 180000 }, async () => {
  const content = await readFile(base+'student_content.js','utf8');
  const worker = await readFile(base+'student_workflow.js','utf8');
  // Only the form-input bridge is executed; no registration/document/offer actions run.
  const start = worker.indexOf("  const origins = ");
  const end = worker.indexOf('  const reasons = ',start);
  assert.ok(start >= 0 && end > start);
  const engine = await readFile(base+'trusted_input.js','utf8');
  const bundle = await build({ stdin: { contents: fixture,resolveDir: process.cwd(),loader: 'js' },bundle: true,write: false,format: 'iife',platform: 'browser' });
  const browser = await chromium.launch({ headless: true,executablePath: process.env.STUDENT_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  try {
    for (const embedded of process.env.STUDENT_TRUSTED_EMBEDDED_ONLY === '1' ? [true] : [false,true]) {
      const context = await browser.newContext({ viewport: { width: 391,height: 664 } });
      const page = await context.newPage();
      let frame: Frame;
      let listener: Function;
      let nativeCommands = 0;
      const outcomes: Array<{ ok: boolean;reason?: string }> = [];
      const keyDelays: number[] = [];
      const pageDelays: number[] = [];
      const diagnostics: any[] = [];
      let rejectDiagnostics = false;
      const cdp = await context.newCDPSession(page);
      const compatibility = process.env.STUDENT_TEST_TRANSPORT === 'dom';
      const scope = { tabId: 7,frameId: embedded ? 3 : 0,verificationId,programId,sessionId: webcrypto.randomUUID(),inputTransport: compatibility ? 'dom' : 'browser' };
      const sender = { id: 'helper',url: formUrl,frameId: scope.frameId,tab: { id: 7,windowId: 8 } };
      const realm = vm.createContext({ crypto: webcrypto,console,Date,Map,Promise,URL,
        safeFields: ['school','first_name','last_name','birth_month','birth_day','birth_year','email'],audit: async (event: string,details: any) => { diagnostics.push({ ...details,event }); },
        setTimeout: (fn: Function,ms: number) => { keyDelays.push(ms); return setTimeout(fn as () => void,ms); },
        chrome: {
          runtime: { id: 'helper',onMessage: { addListener: (fn: Function) => { listener = fn; } } },
          tabs: { sendMessage: async (_tab: number,message: unknown,options: { frameId: number }) => (options.frameId === 0 ? page.mainFrame() : frame).evaluate(message => new Promise(resolve => (window as any).fixtureListener(message,{ id: 'helper' },resolve)),message) },
          debugger: {
            attach: (_target: unknown,_version: string,done: Function) => done(),detach: (_target: unknown,done: Function) => done(),onDetach: { addListener() {} },
            sendCommand: (_target: unknown,method: string,params: any,done: (result: any) => void) => { if (method.startsWith('Input.')) nativeCommands++; cdp.send(method as any,params).then(done,error => { throw error; }); }
          }
        }
      });
      vm.runInContext(engine,realm);
      vm.runInContext(`let cancelled=false;let state=${JSON.stringify({ verificationId,programId,state: 'fill' })}; ${worker.slice(start,end)}; activeStudentFill=${JSON.stringify(scope)}; globalThis.resetScope=()=>{activeStudentFill=undefined;};`,realm);
      const request = (payload: any,source = sender,checkTarget = false,namespace = 'operator.student.trustedFill',details?: unknown) => new Promise<any>(resolve => listener({ namespace,payload,checkTarget,details },source,(result: any) => { if(namespace === 'operator.student.trustedFill')outcomes.push({ ok: result.ok,reason: result.reason }); resolve(result); }));
      await context.exposeBinding('fixtureTrustedDispatch',(_source,message) => {
        if (rejectDiagnostics && message.namespace === 'operator.student.inputDiagnostic') return Promise.reject(new Error('fixture diagnostic channel unavailable'));
        return request(message.payload,sender,message.checkTarget,message.namespace,message.details);
      });
      await context.exposeBinding('fixtureDelay',(_source,ms) => { pageDelays.push(ms as number); });
      await context.addInitScript({ content: `
        window.fixtureSubmits = 0; window.fixtureEvents = [];
        for (const type of ['input','click','keydown','keyup']) document.addEventListener(type,event => window.fixtureEvents.push({ type,trusted: event.isTrusted,id: event.target.id }),true);
        const timeout = window.setTimeout.bind(window);
        window.setTimeout = (fn,ms,...args) => { void window.fixtureDelay(ms); return timeout(fn,ms,...args); };
        window.fixtureDiagnosticDeliveries = [];
        window.fixtureClockJumped = false;
        const fixtureNow = Date.now.bind(Date);
        window.fixtureClockOffset = 0;
        Date.now = () => fixtureNow() + window.fixtureClockOffset;
        window.chrome = { runtime: { id: 'helper',sendMessage: message => {
          if (${process.env.STUDENT_SIMULATE_SLOW_FILL === '1'} && !window.fixtureClockJumped
            && message.namespace === 'operator.student.inputDiagnostic' && message.details?.event === 'complete' && message.details?.field === 'school') {
            window.fixtureClockJumped = true;
            window.fixtureClockOffset += 180000;
          }
          const result = window.fixtureTrustedDispatch(message);
          if (message.namespace === 'operator.student.inputDiagnostic') window.fixtureDiagnosticDeliveries.push(result.catch(() => {}));
          return result;
        },onMessage: { addListener: fn => { window.fixtureListener = fn; } } } };
        window.loadFixtureContent = () => (0,eval)(${JSON.stringify(content)});
      ` });
      await context.route('**/*',route => route.fulfill({ contentType: 'text/html',body: embedded && route.request().url() !== formUrl
        ? `<!doctype html><style>body{margin:0}iframe{position:absolute;left:10px;top:60px;width:360px;height:580px;border:2px solid}</style><iframe src="${formUrl}"></iframe>`
        : '<!doctype html><meta charset="utf-8"><style>input{display:block;margin:5px;height:24px} [role=option]{height:28px}body{margin:8px}</style><div id="root"></div>' }));
      await page.goto(embedded ? 'https://chatgpt.com/fixture' : formUrl);
      frame = embedded ? page.frames().find(item => item.url() === formUrl)! : page.mainFrame();
      assert.ok(frame);
      if (embedded) await page.evaluate(() => (window as any).loadFixtureContent());
      await frame.evaluate(() => (window as any).loadFixtureContent());
      await frame.addScriptTag({ content: bundle.outputFiles[0]!.text });
      await frame.locator('#sid-first-name').waitFor();
      const response = await frame.evaluate(({ record,verificationId,programId,sessionId }) => new Promise<any>(resolve => (window as any).fixtureListener({ namespace: 'operator.student',operation: 'fill',verificationId,programId,fillSessionId: sessionId,args: { record } },{ id: 'helper' },resolve)),{ record,verificationId,programId,sessionId: scope.sessionId });
      assert.equal(response.ok,true,JSON.stringify({ response,outcomes,embedded }));
      if (process.env.STUDENT_SIMULATE_SLOW_FILL === '1') assert.equal(await frame.evaluate(() => (window as any).fixtureClockJumped),true);
      const events = await frame.evaluate(() => (window as any).fixtureEvents as Array<{ type: string;trusted: boolean;id: string }>);
      assert.ok(events.filter(event => event.type === 'input').every(event => event.trusted === !compatibility));
      assert.ok(events.filter(event => ['school-option','month-option'].includes(event.id) && event.type === 'click').every(event => event.trusted === !compatibility));
      assert.equal(events.filter(event => event.id === 'month-option' && event.type === 'click').length,1,'The actual month option must be selected, not just typed into the input.');
      const order = [...new Set(events.filter(event => event.type === 'input').map(event => event.id))];
      assert.deepEqual(order,['sid-college-name','sid-birthdate__month','sid-first-name','sid-last-name','sid-birthdate-day','sid-birthdate-year','sid-email']);
      assert.deepEqual(await frame.locator('input').evaluateAll(elements => Object.fromEntries(elements.map(element => [element.id,(element as HTMLInputElement).value]))),{
        'sid-birthdate__month': 'March','sid-first-name': 'Li','sid-last-name': 'Xu','sid-birthdate-day': '12','sid-birthdate-year': '2001','sid-email': 'a@b.co'
      });
      assert.equal(await frame.evaluate(() => (window as any).fixtureSubmits),0);
      assert.equal(await frame.locator('[data-gla-trusted-target]').count(),0);
      await frame.evaluate(() => Promise.all((window as any).fixtureDiagnosticDeliveries));
      const firstNameEvents = diagnostics.filter(item => item.field === 'first_name');
      assert.deepEqual(firstNameEvents.map(item => item.event),['input_start','input_dispatch','input_transport_ready','input_character','input_character','input_settle_start','input_settle_complete','input_complete']);
      assert.deepEqual(firstNameEvents.filter(item => item.event === 'input_character').map(item => item.characterIndex),[1,2]);
      assert.equal(firstNameEvents.find(item => item.event === 'input_complete').transport,compatibility ? 'dom' : 'browser');
      assert.ok(firstNameEvents.every(item => item.inputSequence === firstNameEvents[0].inputSequence));
      const safeDiagnosticKeys = ['event','field','action','transport','inputSequence','elapsedMs','targetState','characterIndex','inputReason'];
      for (const item of diagnostics) assert.ok(Object.keys(item).every(key => safeDiagnosticKeys.includes(key)));
      assert.equal(JSON.stringify(diagnostics).includes(record.email),false);
      assert.equal(JSON.stringify(diagnostics).includes(scope.sessionId),false);
      assert.equal(JSON.stringify(diagnostics).includes(verificationId),false);
      const characterDelays = compatibility ? pageDelays.filter(ms => ms >= 100 && ms <= 280) : keyDelays;
      assert.ok(characterDelays.length >= 20 && characterDelays.every(ms => ms >= 100 && ms <= 280));
      assert.ok(new Set(characterDelays).size > 1);
      const settles = pageDelays.filter(ms => ms >= 1000);
      assert.equal(settles.length,10);
      assert.ok(settles.every(ms => ms >= 1000 && ms <= 3000));
      assert.ok(new Set(settles).size > 1);
      const before = nativeCommands;
      const payload = { ...scope,token: webcrypto.randomUUID(),action: 'fill',value: 'fixture',mode: 'keyboard',delays: [100,100,100,100,100,100,100] };
      assert.equal((await request(payload,{ ...sender,frameId: 99 })).ok,false);
      assert.equal((await request({ ...payload,sessionId: webcrypto.randomUUID() })).ok,false);
      assert.equal((await request(payload,{ ...sender,url: 'https://example.com/' })).ok,false);
      await page.evaluate(() => {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:999999;background:white';
        overlay.id = 'fixture-overlay'; document.body.append(overlay);
      });
      const blocked = await frame.evaluate(({ record,verificationId,programId,sessionId }) => new Promise<any>(resolve => (window as any).fixtureListener({ namespace: 'operator.student',operation: 'fill',verificationId,programId,fillSessionId: sessionId,args: { record } },{ id: 'helper' },resolve)),{ record,verificationId,programId,sessionId: scope.sessionId });
      assert.equal(blocked.ok,false);
      assert.equal(blocked.code,'student_trusted_input_failed');
      if (compatibility) assert.equal(blocked.inputReason,embedded ? 'student_input_frame_occluded' : 'student_input_target_occluded');
      assert.equal(await frame.locator('[data-gla-trusted-target]').count(),0);
      assert.equal(nativeCommands,before);
      await frame.evaluate(() => Promise.all((window as any).fixtureDiagnosticDeliveries));
      assert.ok(diagnostics.some(item => item.event === 'input_failed' && item.field === 'birth_month'));
      await page.locator('#fixture-overlay').evaluate(element => element.remove());
      if (process.env.STUDENT_REPEAT_FILL === '1') {
        rejectDiagnostics = true;
        const again = await frame.evaluate(({ record,verificationId,programId,sessionId }) => new Promise<any>(resolve => (window as any).fixtureListener({ namespace: 'operator.student',operation: 'fill',verificationId,programId,fillSessionId: sessionId,args: { record } },{ id: 'helper' },resolve)),{ record,verificationId,programId,sessionId: scope.sessionId });
        assert.equal(again.ok,true,'Second synthetic fill must release and reacquire the input scope.');
        assert.equal(await frame.evaluate(() => (window as any).fixtureSubmits),0);
        rejectDiagnostics = false;
      }
      const submitted = await frame.evaluate(({ verificationId,programId,sessionId }) => new Promise<any>(resolve => (window as any).fixtureListener({ namespace: 'operator.student',operation: 'submit',verificationId,programId,fillSessionId: sessionId },{ id: 'helper' },resolve)),{ verificationId,programId,sessionId: scope.sessionId });
      assert.equal(submitted.ok,true,JSON.stringify({ submitted,outcomes }));
      assert.equal(await frame.evaluate(() => (window as any).fixtureSubmits),1);
      await frame.evaluate(() => Promise.all((window as any).fixtureDiagnosticDeliveries));
      assert.ok(diagnostics.some(item => item.event === 'input_complete' && item.field === 'submit' && item.action === 'click'));
      assert.ok(await frame.evaluate(expectedTrusted => (window as any).fixtureEvents.some((event: any) => event.type === 'click' && event.id === 'sid-submit-wrapper__collect-info' && event.trusted === expectedTrusted),!compatibility));
      if (compatibility) assert.equal(nativeCommands,0);
      const afterSubmit = nativeCommands;
      vm.runInContext('resetScope()',realm);
      assert.equal((await request(payload)).ok,false);
      assert.equal(nativeCommands,afterSubmit);
      await context.close();
    }
  } finally { await browser.close(); }
});

const freshFormModes = ['preserved','formless_preserved','ambiguous','disabled','covered','mismatched','wrong_session','wrong_form','beforeinput','move_form_during_check'];
for (const mode of freshFormModes.filter(mode => !process.env.STUDENT_FRESH_FORM_CASE || process.env.STUDENT_FRESH_FORM_CASE === mode)) {
  test(`fresh synthetic DOM form school remount: ${mode}`, {
    skip: process.env.STUDENT_FRESH_FORM_REPEAT !== '1',timeout: 120000
  },async () => {
    const content = await readFile(process.env.STUDENT_TEST_CONTENT_PATH || base+'student_content.js','utf8');
    const worker = await readFile(base+'student_workflow.js','utf8');
    const start = worker.indexOf('  const origins = ');
    const end = worker.indexOf('  const reasons = ',start);
    assert.ok(start >= 0 && end > start);
    const bundle = await build({ stdin: { contents: fixture,resolveDir: process.cwd(),loader: 'js' },bundle: true,write: false,format: 'iife',platform: 'browser' });
    const browser = await chromium.launch({ headless: true,executablePath: process.env.STUDENT_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
    try {
      const context = await browser.newContext({ viewport: { width: 391,height: 664 } });
      const page = await context.newPage();
      let listener: Function;
      let scope = { tabId: 7,frameId: 0,verificationId,programId,sessionId: webcrypto.randomUUID(),inputTransport: 'dom' };
      const sender = { id: 'helper',url: formUrl,frameId: 0,tab: { id: 7,windowId: 8 } };
      const diagnostics: any[] = [];
      const attemptedDiagnostics: any[] = [];
      const delays: number[] = [];
      const dispatches: Array<{ check: boolean;disconnected: boolean;sessionId: string;reason?: string }> = [];
      let revoked = false;
      let moved = false;
      let nativeCommands = 0;
      const realm = vm.createContext({ crypto: webcrypto,console,Date,Map,Promise,URL,setTimeout,
        safeFields: ['school','first_name','last_name','birth_month','birth_day','birth_year','email'],
        audit: async (event: string,details: any) => { diagnostics.push({ ...details,event }); },
        chrome: {
          runtime: { id: 'helper',onMessage: { addListener: (fn: Function) => { listener = fn; } } },
          tabs: { sendMessage: async (_tab: number,message: unknown) => page.evaluate(message => new Promise(resolve => (window as any).fixtureListener(message,{ id: 'helper' },resolve)),message) },
          debugger: { sendCommand: () => { nativeCommands++; throw new Error('Fresh-form regression must not use native input.'); } }
        }
      });
      vm.runInContext(await readFile(base+'trusted_input.js','utf8'),realm);
      vm.runInContext(`let cancelled=false;let state=${JSON.stringify({ verificationId,programId,state: 'fill' })}; ${worker.slice(start,end)}; activeStudentFill=${JSON.stringify(scope)};`,realm);
      await context.exposeBinding('fixtureTrustedDispatch',async (_source,message) => {
        if (message.namespace === 'operator.student.inputDiagnostic') attemptedDiagnostics.push(message.details);
        const disconnected = message.namespace === 'operator.student.trustedFill'
          && await page.evaluate(() => Boolean((window as any).fixtureOriginalSchool && !(window as any).fixtureOriginalSchool.isConnected));
        if (mode === 'wrong_session' && disconnected && !revoked) {
          revoked = true;
          vm.runInContext(`activeStudentFill=${JSON.stringify({ ...scope,sessionId: webcrypto.randomUUID() })};`,realm);
        }
        const result = await new Promise<any>(resolve => listener(message,sender,resolve));
        if (mode === 'move_form_during_check' && disconnected && message.checkTarget === true && !moved
          && result.reason === 'student_dom_transport') {
          moved = await page.evaluate(() => {
            const school = document.querySelector<HTMLInputElement>('#sid-college-name');
            if (!school?.hasAttribute('data-gla-trusted-target') || document.activeElement !== school) return false;
            const otherForm = document.createElement('form');
            otherForm.id='fixture-other-form';document.body.append(otherForm);otherForm.append(school);school.focus();
            return true;
          });
        }
        if (message.namespace === 'operator.student.trustedFill') dispatches.push({
          check: message.checkTarget === true,disconnected,sessionId: message.payload.sessionId,reason: result.reason
        });
        return result;
      });
      await context.exposeBinding('fixtureDelay',(_source,ms) => { delays.push(ms as number); });
      await context.addInitScript({ content: `
        window.fixtureSubmits=0;window.fixtureEvents=[];window.fixtureFormRun=1;window.fixtureRemountMode=${JSON.stringify(mode)};
        window.fixtureDocumentId=crypto.randomUUID();window.fixtureDiagnosticDeliveries=[];
        for(const type of ['input','click']) document.addEventListener(type,event=>window.fixtureEvents.push({type,id:event.target.id,trusted:event.isTrusted,value:event.target.value}),true);
        document.addEventListener('beforeinput',event=>{
          if(window.fixtureRemountMode!=='beforeinput'||window.fixtureFormRun!==2||event.target.id!=='sid-college-name'||event.target.value.length!==2||window.fixtureOriginalSchool)return;
          window.fixtureOriginalSchool=event.target;window.fixturePartialValue=event.target.value;
          const replacement=event.target.cloneNode(true);replacement.value=event.target.value;
          replacement.removeAttribute('data-gla-trusted-target');event.target.replaceWith(replacement);
        },true);
        const timeout=window.setTimeout.bind(window);
        window.setTimeout=(fn,ms,...args)=>{void window.fixtureDelay(ms);return timeout(fn,ms,...args);};
        window.chrome={runtime:{id:'helper',sendMessage:message=>{
          const delivery=window.fixtureTrustedDispatch(message);
          if(message.namespace==='operator.student.inputDiagnostic')window.fixtureDiagnosticDeliveries.push(delivery.catch(()=>{}));
          return delivery;
        },onMessage:{addListener:fn=>{window.fixtureListener=fn;}}}};
      ` });
      // Every URL is fulfilled locally; no account, official form or remote network is used.
      await context.route('**/*',route => route.fulfill({ contentType: 'text/html',body: '<!doctype html><meta charset="utf-8"><style>input{display:block;margin:5px;height:24px}[role=option]{height:28px}body{margin:8px}</style><div id="root"></div>' }));
      await page.goto(formUrl);
      await page.addScriptTag({ content });
      await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
      await page.locator('#sid-first-name').waitFor();
      const documentId = await page.evaluate(() => (window as any).fixtureDocumentId);
      const firstSessionId = scope.sessionId;
      await page.evaluate(() => { (window as any).fixtureOriginalForm = document.querySelector('form'); });
      if (mode === 'formless_preserved') {
        assert.equal(await page.locator('form').count(),0);
        assert.equal(await page.locator('#sid-college-name').evaluate(element => (element as HTMLInputElement).form),null,'Initial school capture must have no form owner.');
      }
      const fill = () => page.evaluate(({ record,verificationId,programId,sessionId }) => new Promise<any>(resolve => (window as any).fixtureListener({ namespace: 'operator.student',operation: 'fill',verificationId,programId,fillSessionId: sessionId,args: { record } },{ id: 'helper' },resolve)),{ record,verificationId,programId,sessionId: scope.sessionId });
      const verifyCompletedForm = async () => {
        const events = await page.evaluate(() => (window as any).fixtureEvents as Array<{ type: string;id: string;trusted: boolean;value?: string }>);
        assert.ok(events.every(event => !event.trusted),'DOM compatibility events must not claim trusted input.');
        assert.deepEqual([...new Set(events.filter(event => event.type === 'input').map(event => event.id))],['sid-college-name','sid-birthdate__month','sid-first-name','sid-last-name','sid-birthdate-day','sid-birthdate-year','sid-email']);
        assert.deepEqual(events.filter(event => event.type === 'input' && event.id === 'sid-college-name').map(event => event.value),['','U','Un','Uni'],'Remount must preserve the prefix without clearing or replaying characters.');
        assert.equal(events.filter(event => event.type === 'click' && event.id === 'school-option').length,1);
        assert.equal(events.filter(event => event.type === 'click' && event.id === 'month-option').length,1);
        assert.deepEqual(await page.locator('input').evaluateAll(elements => Object.fromEntries(elements.map(element => [element.id,(element as HTMLInputElement).value]))),{
          'sid-birthdate__month': 'March','sid-first-name': 'Li','sid-last-name': 'Xu','sid-birthdate-day': '12','sid-birthdate-year': '2001','sid-email': 'a@b.co'
        });
        const characterDelays = delays.filter(ms => ms >= 100 && ms <= 280);
        assert.ok(characterDelays.length >= 20 && new Set(characterDelays).size > 1);
        const settles = delays.filter(ms => ms >= 1000);
        assert.equal(settles.length,10,'Rebinding must not add field settles or change cadence.');
        assert.ok(settles.every(ms => ms <= 3000) && new Set(settles).size > 1);
      };
      assert.equal((await fill()).ok,true,'The first form must fill without any remount.');
      await verifyCompletedForm();
      assert.equal(await page.evaluate(() => Boolean((window as any).fixtureOriginalSchool)),false);
      assert.equal(await page.evaluate(() => (window as any).fixtureSubmits),0);
      await page.evaluate(() => Promise.all((window as any).fixtureDiagnosticDeliveries));
      diagnostics.length=0;attemptedDiagnostics.length=0;delays.length=0;dispatches.length=0;
      scope = { ...scope,sessionId: webcrypto.randomUUID() };
      assert.notEqual(scope.sessionId,firstSessionId);
      vm.runInContext(`activeStudentFill=${JSON.stringify(scope)};`,realm);
      await page.evaluate(() => {
        (window as any).fixtureFormRun=2;(window as any).fixtureEvents=[];(window as any).fixtureDiagnosticDeliveries=[];
        (window as any).fixtureFreshForm();
      });
      assert.equal(await page.evaluate(() => document.querySelector('form') === (window as any).fixtureOriginalForm),true);
      assert.equal(await page.locator('.sid-selected-org__name').count(),0,'The fresh form must not skip school entry.');
      assert.equal(await page.locator('#sid-college-name').inputValue(),'');
      if (mode === 'formless_preserved') {
        await page.locator('#sid-college-name').evaluate(element => { (window as any).fixtureCapturedSchool = element; });
        assert.equal(await page.locator('#sid-college-name').evaluate(element => (element as HTMLInputElement).form),null,'Fresh school capture must remain form-less before typing.');
      }
      const response = await fill();
      await page.evaluate(() => Promise.all((window as any).fixtureDiagnosticDeliveries));
      assert.equal(await page.evaluate(() => (window as any).fixtureDocumentId),documentId,'The repeat must remain in the same document.');
      assert.equal(page.url(),formUrl);
      assert.deepEqual(await page.evaluate(() => ({ connected:(window as any).fixtureOriginalSchool.isConnected,rendered:Boolean((window as any).fixtureOriginalSchool.getClientRects().length),partial:(window as any).fixturePartialValue })),{ connected:false,rendered:false,partial:'Un' });
      if (mode === 'preserved' || mode === 'formless_preserved') {
        assert.equal(response.ok,true,JSON.stringify({ response,diagnostics,dispatches }));
        await verifyCompletedForm();
        assert.equal(await page.evaluate(() => document.querySelector('form') === (window as any).fixtureOriginalForm),true,'Successful rebind must preserve the original form owner.');
        const rebound = diagnostics.filter(item => item.event === 'input_rebound');
        assert.equal(rebound.length,1);
        assert.equal(rebound[0].field,'school');
        assert.equal(rebound[0].targetState.sessionMatches,true);
        assert.equal(rebound[0].targetState.focusChanged,false);
        assert.equal(rebound[0].targetState.connected,true);
        if (mode === 'formless_preserved') {
          assert.equal(await page.locator('form').count(),0,'The entire fill must remain form-less.');
          assert.deepEqual(await page.evaluate(() => ({
            capturedOriginal:(window as any).fixtureCapturedSchool === (window as any).fixtureOriginalSchool,
            replaced:(window as any).fixtureReplacementSchool !== (window as any).fixtureOriginalSchool,
            originalForm:(window as any).fixtureOriginalSchool.form,
            replacementForm:(window as any).fixtureReplacementSchool.form,
            originalValue:(window as any).fixtureOriginalSchool.value,
            replacementPrefix:(window as any).fixtureReplacementValue,
            replacementValue:(window as any).fixtureReplacementSchool.value
          })),{ capturedOriginal:true,replaced:true,originalForm:null,replacementForm:null,originalValue:'Un',replacementPrefix:'Un',replacementValue:'Uni' });
          assert.equal(diagnostics.filter(item => item.event === 'input_complete' && item.field === 'school' && item.action === 'fill').length,1,'The rebound school entry must complete exactly once.');
          assert.equal(diagnostics.filter(item => item.event === 'input_complete' && item.field === 'school' && item.action === 'click').length,1,'School selection must complete exactly once.');
        }
        assert.deepEqual(diagnostics.filter(item => item.event === 'input_character' && item.field === 'school').map(item => item.characterIndex),[1,2,3]);
        const authorization = dispatches.findIndex(item => item.disconnected && !item.check);
        assert.ok(authorization >= 0,'Disconnected school replacement requires fresh worker scope authorization.');
        assert.ok(dispatches.slice(authorization+1).some(item => item.check && item.sessionId === scope.sessionId),'Rebind must retain worker target checks.');
      } else {
        assert.equal(response.ok,false,JSON.stringify({ mode,response,diagnostics }));
        assert.equal(response.code,'student_trusted_input_failed');
        assert.equal(response.field,'school');
        const events = await page.evaluate(() => (window as any).fixtureEvents as Array<{ type: string;id: string;value?: string }>);
        assert.deepEqual(events.filter(event => event.type === 'input').map(event => [event.id,event.value]),[['sid-college-name',''],['sid-college-name','U'],['sid-college-name','Un']],'Unsafe replacement must not receive more characters or continue to later fields.');
        assert.equal(events.filter(event => event.type === 'click').length,0);
        assert.equal(diagnostics.filter(item => item.event === 'input_rebound').length,mode === 'move_form_during_check' ? 1 : 0);
        if (mode === 'wrong_session') {
          assert.ok(dispatches.some(item => item.disconnected && item.reason === 'student_input_scope_rejected'));
          assert.ok(attemptedDiagnostics.some(item => item.event === 'failed' && item.field === 'school'),'Revoked worker scope rejects telemetry, but the content-side failure must still be observable.');
          assert.equal(diagnostics.some(item => item.event === 'input_failed'),false);
        } else assert.ok(diagnostics.some(item => item.event === 'input_failed' && item.field === 'school'));
        if (mode === 'move_form_during_check') {
          assert.equal(moved,true,'Move the adopted input only after a successful full worker check, before its reply is delivered.');
          assert.equal(await page.locator('#fixture-other-form #sid-college-name').inputValue(),'Un');
        }
      }
      assert.equal(await page.evaluate(() => (window as any).fixtureSubmits),0);
      assert.equal(await page.locator('[data-gla-trusted-target]').count(),0);
      assert.equal(await page.evaluate(() => (window as any).fixtureOriginalSchool.hasAttribute('data-gla-trusted-target')),false);
      assert.equal(nativeCommands,0);
      await context.close();
    } finally { await browser.close(); }
  });
}
