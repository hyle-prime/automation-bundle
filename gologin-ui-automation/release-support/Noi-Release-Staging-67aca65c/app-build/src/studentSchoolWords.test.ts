import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
const source=await readFile(new URL('../extensions/chatgpt-login-helper/student_content.js',import.meta.url),'utf8');
const helperStart=source.indexOf('  const matchingOption =');
const helpers=source.slice(helperStart,source.indexOf('  const rejected =',helperStart));
const label='University of Southern Mississippi';
function fixture(appearAfter=1,options:{duplicate?:boolean;disabled?:boolean;wrong?:boolean;delayed?:boolean}={}){
 let now=0,reads=0,clicks=0;const typed:string[]=[],starts:unknown[]=[];const input={value:''};
 const name={textContent:options.wrong?'University of Southern Mississippi Other Campus':label};
 const option={textContent:label+' City',disabled:options.disabled,getAttribute:()=>null,hasAttribute:()=>false,querySelectorAll:()=>[name]};
 const menu={querySelectorAll:()=>{reads++;return typed.length>=appearAfter&&(!options.delayed||reads>4)?options.duplicate?[option,option]:[option]:[];}};
 const context:any={Date:{now:()=>now},randomMs:()=>1000,setTimeout:(callback:()=>void,ms:number)=>{now+=ms;callback();},
  document:{getElementById:()=>menu},visible:(node:unknown)=>!!node,normalize:(text:string)=>text.replace(/\s+/g,' ').trim(),
  trustedFormInput:async(element:unknown,action:string,value?:string,keepFocus?:boolean,startValue?:string)=>{
   if(action==='click'){assert.equal(element,option);clicks++;return;}
   assert.equal(keepFocus,true);assert.equal(element,input);if(startValue!==undefined)assert.equal(input.value,startValue);
   typed.push(value!);starts.push(startValue);input.value=value!;
  },settleField:async()=>{},readyInput:async()=>input,one:()=>input,
  wait:async(check:()=>unknown)=>{const result=check();if(!result)throw Error('not found');return result;},
  identity:()=>({verificationId:'same-session'}),checkRateLimit:()=>{},formError:(code:string)=>Object.assign(Error(code),{code})};
 runInNewContext(helpers+'\nglobalThis.search=searchSchool;',context);
 return {search:(value=label)=>context.search(value),typed,starts,clicks:()=>clicks,elapsed:()=>now};
}
test('selects exact full school after first word without typing the remaining words',async()=>{
 const f=fixture();await f.search();assert.deepEqual(f.typed,['University']);assert.equal(f.clicks(),1);assert.equal(f.elapsed(),0);
});
test('appends successive words while retaining the previous prefix and stops after the first exact result',async()=>{
 const f=fixture(3);await f.search();assert.deepEqual(f.typed,['University','University of','University of Southern']);assert.deepEqual(f.starts,[undefined,'University','University of']);assert.equal(f.clicks(),1);
});
test('checks asynchronous suggestions during settling instead of waiting the entire interval',async()=>{
 const f=fixture(1,{delayed:true});await f.search();assert.equal(f.typed.length,1);assert.equal(f.clicks(),1);assert(f.elapsed()<1000);
});
test('when necessary types the full original school including spacing',async()=>{
 const f=fixture(4);await f.search('  University  of Southern Mississippi  ');assert.equal(f.typed.at(-1),'  University  of Southern Mississippi  ');assert.equal(f.clicks(),1);
});
for(const options of [{duplicate:true},{disabled:true},{wrong:true}])test('does not select ambiguous, disabled or merely similar schools '+JSON.stringify(options),async()=>{
 const f=fixture(1,options);await assert.rejects(f.search());assert.equal(f.clicks(),0);
});
