'use strict';
// Fixed profile-tab toast; no page content is read.
const NoiToast = (() => {
  function renderToast() {
    const root = document.documentElement;
    if (!root) return false;
    const key = Symbol.for('noi.proxy-applied-toast');
    const last = globalThis[key];
    if (last) last.remove();
    const host = document.createElement('div');
    for (const [name, value] of Object.entries({
      all:'initial',position:'fixed',top:'16px',left:'0',right:'0',
      display:'flex','justify-content':'center','pointer-events':'none','z-index':'2147483647'
    })) host.style.setProperty(name,value,'important');
    const shadow=host.attachShadow({mode:'closed'});
    const pill=document.createElement('div');
    pill.lang='vi';
    pill.setAttribute('role','status');
    Object.assign(pill.style,{
      boxSizing:'border-box',maxWidth:'calc(100vw - 24px)',padding:'10px 16px',
      border:'1px solid #53786e',borderRadius:'999px',color:'#f1fff9',
      backgroundColor:'#173f34',boxShadow:'0 3px 18px rgba(0, 0, 0, .35)',
      font:'600 14px/1.4 system-ui, sans-serif',textAlign:'center',pointerEvents:'none'
    });
    shadow.appendChild(pill);
    root.appendChild(host);
    const announce=setTimeout(()=>{pill.textContent='Nối: Đã áp dụng proxy cho profile';},30);
    let dismiss;
    const state={remove(){clearTimeout(announce);clearTimeout(dismiss);host.remove();
      if(globalThis[key]===state)delete globalThis[key];}};
    globalThis[key]=state;
    dismiss=setTimeout(state.remove,3500);
    return true;
  }
  async function show(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0) return false;
    try {
      const results=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},world:'ISOLATED',func:renderToast});
      return Array.isArray(results)&&results.some(row=>row.frameId===0&&row.result===true);
    } catch { return false; }
  }
  return {show};
})();
