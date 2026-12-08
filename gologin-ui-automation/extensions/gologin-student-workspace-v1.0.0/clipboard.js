export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* Local fallback only. */ }
  const active=document.activeElement;
  const selection=window.getSelection();
  const ranges=Array.from({length:selection?.rangeCount || 0},(_,i)=>selection.getRangeAt(i).cloneRange());
  const inputSelection=active && typeof active.selectionStart==='number' ? {start:active.selectionStart,end:active.selectionEnd,direction:active.selectionDirection} : null;
  const x=window.scrollX,y=window.scrollY;
  const area=document.createElement('textarea');
  area.value=text; area.setAttribute('aria-hidden','true'); area.tabIndex=-1;
  Object.assign(area.style,{position:'fixed',left:'-10000px',top:'0',opacity:'0'});
  document.body.append(area);
  let success=false;
  try { area.focus({preventScroll:true}); area.select(); success=document.execCommand('copy'); }
  finally {
    area.remove(); active?.focus({preventScroll:true});
    selection?.removeAllRanges(); for(const range of ranges) selection?.addRange(range);
    if(inputSelection) active.setSelectionRange(inputSelection.start,inputSelection.end,inputSelection.direction);
    window.scrollTo(x,y);
  }
  if(!success) throw new Error('CLIPBOARD_FAILED');
}
export async function copyFeedback(button,text) {
  await copyText(text);
  const original=button.dataset.originalLabel || button.textContent;
  button.dataset.originalLabel=original;
  clearTimeout(button._copyTimer); button.textContent='Đã copy ✓'; button.classList.add('copied');
  button._copyTimer=setTimeout(()=>{button.textContent=original;button.classList.remove('copied');},1200);
}
