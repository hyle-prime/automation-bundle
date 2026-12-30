'use strict';
// Definitions are called only after popup.js initializes its own state.
let localAppFound = false, checking=false, checkedAt=0, checkedFor='', confirmed='';
async function checkVisible(target) {
  checking=true; checkedFor=target; confirmed=''; localAppFound=false;
  try {
    const tab=await originalTab;
    if(!tab || tab.incognito) return;
    const reply=await send({op:'rankDiscover',readinessOnly:true});
    if(reply?.legacy===true) localAppFound=(await send({op:'rankDiscover'}))===true;
    else if(typeof reply?.verified==='string' && /^[a-f0-9]{12}$/.test(reply.verified) &&
            Number.isSafeInteger(reply.checkedAt) && Date.now()>=reply.checkedAt && Date.now()-reply.checkedAt<30_000) {
      confirmed=checkedFor=reply.verified; checkedAt=reply.checkedAt;
    }
  } catch { /* No evidence of a live app. Never infer readiness from a cached pair. */ }
  finally {
    if(!confirmed) checkedAt=Date.now();
    checking=false;
    if(el('rank-pair-status')?.isConnected) void run({op:'status'});
  }
}
function renderRank() {
  const rank=state?.rank, job=rank?.job;
  const target=rank?.native && rank.paired && !rank.paused ? rank.fingerprint : '';
  const age=Date.now()-checkedAt;
  if(rank && !checking && (!checkedAt || (target && (checkedFor!==target || age<0 || age>=30_000))))
    void checkVisible(target);
  const nativeLabel=checking ? 'Đang kiểm tra kết nối với ứng dụng Windows…'
    : target && confirmed===target && age>=0 && age<30_000 ? 'Đã kết nối tự động với ứng dụng Windows.'
    : 'Chưa xác nhận được kết nối với ứng dụng Windows. Nối sẽ tự kiểm tra lại.';
  const pending=['starting','queued','running','applying'].includes(job?.phase);
  el('rank-pair').hidden=!!rank?.fingerprint;
  el('rank-pair').textContent=rank?.paused ? 'Bật lại ghép nối' : 'Thử ghép nối';
  el('rank-ready').hidden=!rank?.fingerprint || rank?.paired;
  el('rank-ready').textContent='Mã trùng, xác nhận';
  el('rank-forget').hidden=rank?.paused===true;
  el('rank-start').hidden=!rank?.paired || pending;
  el('rank-start').disabled=!state || !Noi.writable(state,true);
  el('rank-cancel').hidden=!pending || job?.phase==='applying';
  el('rank-pair-status').textContent=rank?.paired && !rank?.paused ? (rank.native ? nativeLabel : 'Profile đã ghép. Ứng dụng Windows phải đang mở.')
    : rank?.paused ? 'Đã tắt tự ghép trong profile này. Bạn có thể bật lại.'
    : rank?.fingerprint ? (rank.pairing==='reported' ? 'App báo đã chấp thuận' : 'Chờ xác nhận')
      +' · mã '+rank.fingerprint+'. Chỉ bấm Mã trùng, xác nhận nếu đúng mã trong app Windows.'
    : rank?.pairing==='native-wait' ? 'Đang chờ ứng dụng Windows. Nối sẽ tự thử lại.'
    : rank?.automatic && rank.pairing==='blocked' ? 'Orbita chưa cho phép Nối kết nối với ứng dụng Windows.'
    : rank?.automatic && rank.pairing==='manual' ? 'Chưa xác minh được kết nối tự động. Kiểm tra phiên bản ứng dụng Windows và Nối.'
    : rank?.automatic ? 'Đang chờ Nối xác nhận kết nối với ứng dụng Windows.'
    : rank?.pairing==='manual' ? 'Chưa kết nối tự động. Bấm Thử ghép nối để dùng xác nhận thủ công.'
    : rank?.pairing==='expired' ? 'Yêu cầu đã hết hạn. Bấm Thử ghép nối để tạo mã mới.'
    : localAppFound || rank?.online ? 'Đã thấy ứng dụng Windows. Khi mã hiện, so khớp và xác nhận một lần.'
      : 'Mở app Windows. Lần đầu nhập ID của Nối trong CliProxy • Top N. Nếu không thấy mã, bấm Thử ghép nối.';
  const errors={
    ROUTE_CHANGED:'Cấu hình proxy đã đổi. Nối không áp dụng kết quả cũ.',
    EXPIRED:'Lượt đo hết hạn hoặc kết nối đã mất.',
    LINK_INVALID:'Kết nối không còn hiệu lực; không gửi lại lượt đo.',
    LOCAL:'Không xác nhận lại được ứng dụng Windows; không áp dụng proxy.',
    UNKNOWN_JOB:'Ứng dụng không còn lượt đo này. Nối không tự gửi lại.',
    SIGNATURE:'Không xác minh được phản hồi. Không áp dụng proxy.',
    SESSION_RESTARTED:'Ứng dụng Windows đã mở lại. Lượt đo cũ dừng; Nối không tự gửi lại.',
    NOT_CONFIRMED:'Chưa xác nhận được cấu hình mới. Kiểm tra proxy hiện hành.',
    INTERRUPTED:'Lượt áp dụng bị gián đoạn. Nối không tự áp dụng lại.'
  };
  const lines={
    starting:'Đang gửi yêu cầu…',
    queued:'Đang chờ'+(job?.position ? ' (vị trí '+job.position+')' : '')+'…',
    running:'Đang đo hoặc chờ ứng dụng Windows phản hồi…',
    applying:'Đang kiểm tra và áp dụng…',
    applied:job && 'Đã áp dụng · '+Math.round(job.ms)+' ms · đã đo '+job.tested+'/30, lỗi '+job.failed+'.',
    canceled:errors[job?.reason] || 'Đã hủy áp dụng. Yêu cầu đã gửi có thể vẫn tính hạn mức.',
    failed:errors[job?.reason] || 'Không hoàn tất được lượt đo hoặc áp dụng proxy.'
  };
  el('rank-status').textContent=lines[job?.phase] || '';
}
function setupRankUi() {
  document.addEventListener('visibilitychange',()=>{ if(!document.hidden && state?.rank?.native) renderRank(); });
  el('rank-pair').addEventListener('click',async()=>{
    // First browser-level Local Network Access grant, if required, can only be
    // requested by a visible document. This user-click probe never ranks.
    const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),8000);
    try {
      const tab=await originalTab;
      if(!tab?.incognito && !localAppFound &&
          await chrome.permissions.contains({origins:['http://127.0.0.1/*']})===true) await fetch('http://127.0.0.1:18479/v1/probe',{
        method:'POST',headers:{'Content-Type':'application/json'},body:'{}',
        credentials:'omit',redirect:'error',cache:'no-store',mode:'cors',referrerPolicy:'no-referrer',signal:abort.signal
      });
    } catch { /* let the worker show the scoped diagnostic */ }
    finally { clearTimeout(timer); abort.abort(); }
    if(el('rank-pair-status')?.isConnected) void run({op:'rankPair'});
  });
  el('rank-ready').addEventListener('click',()=>run({op:'rankReady'}));
  el('rank-forget').addEventListener('click',()=>run({op:'rankForget'}));
  el('rank-start').addEventListener('click',()=>run({op:'rankStart',region:el('region').value,protocol:el('clip-scheme').value}));
  el('rank-cancel').addEventListener('click',()=>run({op:'rankCancel'}));
  chrome.storage?.onChanged?.addListener((change,area)=>{
    if(area==='session' && change.noiRankPair && state?.rank?.automatic) {
      confirmed=''; checkedAt=0;
      el('rank-pair-status').textContent='Đang kiểm tra kết nối với ứng dụng Windows…';
      void run({op:'status'});
    }
  });
  const observeUntil=Date.now()+180_000;
  setInterval(()=>{
    const rank=state?.rank;
    if(rank?.native && rank.paired && !checking && !document.hidden &&
       (Date.now()<checkedAt || Date.now()-checkedAt>=30_000)) renderRank();
    if(['starting','queued','running','applying'].includes(rank?.job?.phase) ||
        rank && !rank.paired && !rank.paused && Date.now()<observeUntil) run({op:'status'});
  },1800);
}
