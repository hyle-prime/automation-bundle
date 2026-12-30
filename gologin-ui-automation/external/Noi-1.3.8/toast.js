'use strict';
// Fixed profile-tab toast; no page content is read.
const NoiToast = (() => {
  function renderToast(visibleOnly = false) {
    if (visibleOnly && document.visibilityState !== "visible") return false;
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
  async function show(tabId, visibleOnly = false) {
    if (!Number.isInteger(tabId) || tabId < 0) return false;
    try {
      const details={target:{tabId,frameIds:[0]},world:'ISOLATED',func:renderToast};
      if (visibleOnly) details.args=[true];
      const results=await chrome.scripting.executeScript(details);
      return Array.isArray(results)&&results.some(row=>row.frameId===0&&row.result===true);
    } catch { return false; }
  }
  const windowOk=w=>Number.isInteger(w?.id) && w.id>=0 && w.type==='normal' &&
    w.focused===true && w.incognito===false;
  function webPage(url) {
    if(typeof url!=='string' || url.length>4096) return false;
    try {
      const page=new URL(url), host=page.hostname.toLowerCase();
      return ['http:','https:'].includes(page.protocol) && !page.username && !page.password &&
        /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(host) &&
        !/(?:^|\.)(?:localhost|local|internal|localhost\.localdomain|cliproxy\.io)$/i.test(host);
    } catch { return false; }
  }
  async function afterExternalRankApplied(stillAllowed) {
    // Own profile's already-focused regular window only. No windows update,
    // permissions request, page inspection or endpoint-specific information.
    // Without the tabs permission, disclosed URL for an ordinary web tab
    // outside both manifest host grants comes from existing activeTab access.
    if (typeof stillAllowed!=='function' || chrome.extension?.inIncognitoContext ||
        !chrome.windows?.getLastFocused || !chrome.tabs?.query) return false;
    try {
      if(!stillAllowed()) return false;
      const focus=()=>chrome.windows.getLastFocused({windowTypes:['normal'],populate:false});
      const eligible=async w=>{
        if(!windowOk(w)) return null;
        const tabs=await chrome.tabs.query({active:true,windowId:w.id});
        if(!Array.isArray(tabs) || tabs.length!==1) return null;
        const [t]=tabs;
        return Number.isInteger(t?.id) && t.id>=0 && t.windowId===w.id && t.active===true &&
          t.incognito===false && !t.pendingUrl && webPage(t.url) ? {id:t.id,url:t.url} : null;
      };
      const initial=await focus(), before=await eligible(initial);
      if(!before || !stillAllowed()) return false;
      const latest=await focus(), now=latest?.id===initial.id ? await eligible(latest) : null;
      if(!now || now.id!==before.id || now.url!==before.url || !stillAllowed()) return false;
      // Chromium still verifies permission when starting the isolated script.
      return show(now.id,true);
    } catch { return false; }
  }
  return {show,afterExternalRankApplied};
})();
