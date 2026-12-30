import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const record = { schoolName: 'Stanford University',firstName: 'Fixture',lastName: 'Student',birthMonth: 3,birthDay: 12,birthYear: 2001,email: 'fixture@example.edu' };
const fixture = `
import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
function App() {
 const [values,setValues]=useState(window.fixtureMode==='filtered'?{'sid-birthdate__month':'January'}:window.fixtureMode==='preselected'?{'sid-college-name':'Stanford University'}:{}); const [selected,setSelected]=useState(window.fixtureMode==='preselected'?'Stanford University':window.fixtureMode==='wrongselected'?'Other University':null); const [schoolOpen,schoolMenu]=useState(false); const [monthOpen,monthMenu]=useState(false);
 window.fixtureValues=values;
 const change=(id,value)=>setValues(previous=>({...previous,[id]:value}));
 const field=id=>React.createElement('input',{id,key:id,value:values[id]||'',onChange:e=>{if(window.fixtureMode==='snapshot'&&!['sid-college-name','sid-birthdate__month'].includes(id)){const next={...values,[id]:e.target.value};setTimeout(()=>setValues(next),15);}else change(id,e.target.value); if(id==='sid-birthdate__month')setTimeout(()=>monthMenu(true),80); if(id==='sid-college-name')setTimeout(()=>schoolMenu(true),80);},onClick:()=>{if(id==='sid-birthdate__month')setTimeout(()=>monthMenu(true),80);}});
 const schoolOption=(label,location,key,hidden=false)=>React.createElement('div',{key,role:'option',style:hidden?{display:'none'}:{},'aria-disabled':window.fixtureMode==='disabled'&&key==='exact'?'true':undefined,onClick:()=>{window.fixtureSchoolClicks++;change('sid-college-name',label);schoolMenu(false);if(['chip','gmail'].includes(window.fixtureMode))setSelected(label);}},...(window.fixtureMode==='flat'&&key==='exact'?[label]:[React.createElement('span',{className:'sid-organization-list__name'},label),React.createElement('span',{className:'sid-organization-list__location'},location)]));
 return React.createElement('form',{onSubmit:e=>{e.preventDefault();window.fixtureSubmits++;}},
 React.createElement('p',null,'School-issued email'), selected&&React.createElement('div',{className:'sid-field sid-college-name-id'},React.createElement('div',{className:'sid-selected-org__name'},selected,React.createElement('span',{className:'sid-selected-org__location'},'Stanford, CA'))),
 ['sid-college-name','sid-first-name','sid-last-name','sid-birthdate__month','sid-birthdate-day','sid-birthdate-year','sid-email'].filter(id=>id!=='sid-college-name'||!selected).map(field),
 React.createElement('div',{role:'listbox',id:'unrelated-menu'},schoolOption('Stanford University','Unrelated','unrelated')),
 schoolOpen&&React.createElement('div',{id:'sid-college-name-menu',role:'listbox'},
 schoolOption('Stanford University Extension','Wrong','substring'),schoolOption('Stanford University','Hidden','hidden',true),
 ...(window.fixtureMode==='unrelated'?[]:[schoolOption('Stanford University','Stanford, CA','exact')]),
 ...(window.fixtureMode==='duplicate'?[schoolOption('Stanford University','Different campus','duplicate')]:[])),
 monthOpen&&React.createElement('div',{id:'sid-birthdate__month-menu',role:'listbox'},['January','February','March'].filter(name=>window.fixtureMode!=='filtered'||name.includes(values['sid-birthdate__month']||'')).map(name=>React.createElement('div',{key:name,role:'option',onClick:()=>{window.fixtureMonthClicks++;change('sid-birthdate__month',name);monthMenu(false);}},name))),
 React.createElement('button',{type:'submit'},'Submit'));
}
createRoot(document.getElementById('root')).render(React.createElement(App));
`;
const expected = { 'sid-college-name':record.schoolName,'sid-first-name':record.firstName,'sid-last-name':record.lastName,'sid-birthdate__month':'March','sid-birthdate-day':'12','sid-birthdate-year':'2001','sid-email':record.email };

test('student helpers fill controlled React fields using scoped school name and month options', async () => {
 const bundle = await build({stdin:{contents:fixture,resolveDir:process.cwd(),loader:'js'},bundle:true,write:false,format:'iife',platform:'browser'});
 const browser = await chromium.launch({headless:true,executablePath:process.env.STUDENT_TEST_BROWSER||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 try {
  for(const helper of ['extensions/chatgpt-login-helper/student_content.js','extensions/student-verification-helper/content.js']) {
   const source = await readFile(helper,'utf8');
   const context=await browser.newContext();
   await context.addInitScript(`window.chrome={runtime:{id:'helper',onMessage:{addListener:fn=>window.fixtureListener=fn}}};window.fixtureSchoolClicks=0;window.fixtureMonthClicks=0;window.fixtureSubmits=0;${source}`);
   await context.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'}));
   const page=await context.newPage();
   const invoke=()=>page.evaluate(({record,helper})=>new Promise<any>(resolve=>window.fixtureListener(helper.includes('chatgpt-login')?{namespace:'operator.student',operation:'fill',verificationId:'aaaaaaaaaaaaaaaaaaaaaaaa',args:{record}}:{type:'operator.student.fill',fields:[record.schoolName,record.firstName,record.lastName,record.birthMonth,record.birthDay,record.birthYear,record.email].join('\n')},{id:'helper'},resolve)),{record,helper});
   for(const mode of (process.env.STUDENT_FILL_SCENARIO?[process.env.STUDENT_FILL_SCENARIO]:process.env.STUDENT_FILL_SNAPSHOT_BASELINE==='1'?['snapshot']:process.env.STUDENT_FILL_NEW_BASELINE==='1'?['chip','filtered','gmail']:['normal','flat','duplicate','disabled','unrelated','chip','filtered','gmail','preselected','wrongselected','snapshot'])) {
    await page.goto('https://services.sheerid.com/verify/bbbbbbbbbbbbbbbbbbbbbbbb/?verificationId=aaaaaaaaaaaaaaaaaaaaaaaa');
    await page.evaluate(mode=>window.fixtureMode=mode,mode);await page.addScriptTag({content:bundle.outputFiles[0].text});await page.locator('#sid-first-name').waitFor();
    const testRecord={...record,email:mode==='gmail'?'fixture@gmail.com':record.email};
    const response=await page.evaluate(({record,helper})=>new Promise<any>(resolve=>window.fixtureListener(helper.includes('chatgpt-login')?{namespace:'operator.student',operation:'fill',verificationId:'aaaaaaaaaaaaaaaaaaaaaaaa',args:{record}}:{type:'operator.student.fill',fields:[record.schoolName,record.firstName,record.lastName,record.birthMonth,record.birthDay,record.birthYear,record.email].join('\n')},{id:'helper'},resolve)),{record:testRecord,helper});
    if(process.env.STUDENT_FILL_NEW_BASELINE==='1'||process.env.STUDENT_FILL_SNAPSHOT_BASELINE==='1'){assert.equal(response.ok,false);console.log(helper,mode,response.error||response.message);continue;}
    if(process.env.STUDENT_FILL_BASELINE==='1') {assert.equal(response.ok,false);console.log(helper,mode,response.error||response.message);break;}
    if(['normal','flat','chip','filtered','gmail','preselected','snapshot'].includes(mode)) {
     const wanted={...expected,'sid-email':testRecord.email};
     assert.equal(response.ok,true,JSON.stringify(response));await page.locator('#sid-email').blur();
     await page.waitForFunction(expected=>Object.entries(expected).every(([id,value])=>window.fixtureValues[id]===value),wanted).catch(async()=>{assert.deepEqual(await page.evaluate(()=>window.fixtureValues),wanted);});
     assert.deepEqual(await page.evaluate(()=>window.fixtureValues),wanted);
     const domValues=await page.locator('input').evaluateAll(inputs=>Object.fromEntries(inputs.map(input=>[input.id,input.value])));
     if(['chip','gmail','preselected'].includes(mode))domValues['sid-college-name']=await page.locator('.sid-selected-org__name').evaluate(el=>{const clone=el.cloneNode(true);clone.querySelector('.sid-selected-org__location').remove();return clone.textContent;});
     assert.deepEqual(domValues,wanted);
     assert.equal(await page.evaluate(()=>window.fixtureSchoolClicks),mode==='preselected'?0:1);assert.equal(await page.evaluate(()=>window.fixtureMonthClicks),1);
    } else {assert.equal(response.ok,false);assert.equal(await page.evaluate(()=>window.fixtureSchoolClicks),0);}
    assert.equal(await page.evaluate(()=>window.fixtureSubmits),0);
   }
   await context.close();
  }
 } finally {await browser.close();}
});

