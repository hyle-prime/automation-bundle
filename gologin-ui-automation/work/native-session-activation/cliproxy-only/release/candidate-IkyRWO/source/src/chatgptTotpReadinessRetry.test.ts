import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import test from "node:test";
const source=readFileSync("extensions/chatgpt-login-helper/content.js","utf8");
const body=source.slice(source.indexOf("  async function fillTotpStep("),source.indexOf("  function createRegistrationTransitionWatch("));
test("TOTP readiness polls reuse the live code without consuming generation budget",async()=>{
  const input={value:"",isConnected:true};
  let requests=0,attempts=0,receipts=0,diagnostics=0;
  const config:any={nonce:"fixture"};
  const api=runInNewContext(`${body}\n({fillTotpStep})`,{
    Date:{now:()=>90000},SELECTORS:{totpInput:[]},TIMEOUTS:{},
    detectState:()=>"totp_step",
    waitForVisible:async()=>input,loginPreDispatchExhausted:async()=>false,
    requestTotpCode:async()=>{requests++;return "123456";},
    fillInput:async(_input:unknown,code:string)=>{input.value=code;return true;},
    authorizeUntilStoppedAction:async()=>true,
    submitClaimedLoginStep:async()=>++attempts>8,
    diagnoseLoginSubmit:async()=>{diagnostics++;},
    sendAutomationSubmitReceipt:async()=>{receipts++;return true;},
    waitForState:async()=>"logged_in",loginTransitionTimeout:()=>1,sendState:async()=>{}
  });
  for(let i=0;i<8;i++)assert.equal(await api.fillTotpStep(config,false,{}),"totp_submit_failed");
  assert.equal(await api.fillTotpStep(config,false,{}),"logged_in");
  assert.equal(requests,1);assert.equal(receipts,1);assert.equal(diagnostics,8);
  assert.equal(config.loginTotpFillWindows.has(input),false);
});
