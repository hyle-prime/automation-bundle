'use strict';
// Definitions are called only after popup.js initializes its own state.
function renderRank() {
  const rank=state?.rank, job=rank?.job;
  const pending=['starting','queued','running','applying'].includes(job?.phase);
  el('rank-pair').hidden=!!rank?.fingerprint;
  el('rank-ready').hidden=!rank?.fingerprint || rank?.paired;
  el('rank-forget').hidden=!rank?.fingerprint;
  el('rank-start').hidden=!rank?.paired || pending;
  el('rank-start').disabled=!state || !Noi.writable(state,true);
  el('rank-cancel').hidden=!pending || job?.phase==='applying';
  el('rank-pair-status').textContent=rank?.paired ? 'Đã kết nối cho phiên này.'
    : rank?.fingerprint ? 'Mã đối chiếu: '+rank.fingerprint+'. So khớp trong ứng dụng Windows rồi kiểm tra ghép nối.'
    : 'Trong CliProxy • Top N, mở ghép nối bằng ID của Nối.';
  const errors={
    ROUTE_CHANGED:'Cấu hình proxy đã đổi. Nối không áp dụng kết quả cũ.',
    EXPIRED:'Lượt đo hết hạn hoặc kết nối đã mất.',
    UNKNOWN_JOB:'Ứng dụng không còn lượt đo này. Nối không tự gửi lại.',
    SIGNATURE:'Không xác minh được phản hồi. Không áp dụng proxy.',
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
  el('rank-pair').addEventListener('click',async()=>{
    const button=el('rank-pair');
    if(button.disabled)return;
    button.disabled=true;
    try {
      const ok=await chrome.permissions.request({origins:['http://127.0.0.1/*']});
      if(ok)await run({op:'rankPair'});
      else notice('Chưa cấp quyền kết nối ứng dụng Windows.');
    } catch {notice('Không xin được quyền kết nối ứng dụng Windows.');}
    finally {button.disabled=false;}
  });
  el('rank-ready').addEventListener('click',()=>run({op:'rankReady'}));
  el('rank-forget').addEventListener('click',()=>run({op:'rankForget'}));
  el('rank-start').addEventListener('click',()=>run({op:'rankStart',region:el('region').value,protocol:el('clip-scheme').value}));
  el('rank-cancel').addEventListener('click',()=>run({op:'rankCancel'}));
  setInterval(()=>{
    if(['starting','queued','running','applying'].includes(state?.rank?.job?.phase))run({op:'status'});
  },1800);
}
