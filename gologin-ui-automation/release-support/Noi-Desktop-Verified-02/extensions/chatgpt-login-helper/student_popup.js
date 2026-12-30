(() => {
  const refresh = async action => {
    const data = await chrome.runtime.sendMessage({ namespace: 'operator.student.popup', action });
    document.querySelector('#shortcut-value').textContent = data?.shortcut || 'Chưa được cấp';
    const count = Number.isInteger(data?.flowRunCount) ? data.flowRunCount : 0;
    const limit = Number.isInteger(data?.flowRunLimit) ? data.flowRunLimit : undefined;
    document.querySelector('#flow-count-value').textContent = `${count} / ${limit ?? 'chờ Operator'}`;
    const progress = document.querySelector('#flow-progress');
    if (limit) { progress.max = limit; progress.value = count; progress.hidden = false; }
    else progress.hidden = true;
    const state = data?.state || 'Không có kết nối';
    const stateLabel = document.querySelector('#state-label');
    stateLabel.textContent = state;
    stateLabel.className = 'state' + (data?.running ? ' running' : state === 'Sẵn sàng' ? ' ready' : '');
    const detail = [data?.command,data?.message,
      ({native_request:'Đang nhận PDF từ host',native_validated:'Đã kiểm tra PDF hợp lệ',transfer_chunks:'Đang chuyển PDF vào form',submit_intent:'Đang chờ xác nhận Submit',submitted:'Đã xác nhận Submit'})[data?.documentPhase],
      Number.isInteger(data?.documentUploadCount) ? `Upload tài liệu: ${data.documentUploadCount}/3` : undefined,
      typeof data?.documentRequestId === 'string' ? `PDF request_id: ${data.documentRequestId}` : undefined].filter(Boolean).join('\n');
    document.querySelector('#status-detail').textContent = detail;
    document.querySelector('#status-detail').hidden = !detail;
    document.querySelector('#cancel').disabled = !data?.running;
    document.querySelector('#start').disabled = !data || data.running;
    const record = typeof data?.recordText === 'string' && data.recordText.split('\n').length === 7 ? data.recordText : '';
    if (document.querySelector('#record-text').value !== record) {
      document.querySelector('#copy-result').textContent = '';
      document.querySelector('#copy-result').classList.remove('error');
    }
    document.querySelector('#record-text').value = record;
    document.querySelector('#record').classList.toggle('visible',Boolean(record));
  };
  document.querySelector('#copy-record').addEventListener('click', async () => {
    const field = document.querySelector('#record-text'); const result = document.querySelector('#copy-result');
    if (!field.value) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(field.value);
      else { field.focus(); field.select(); if (!document.execCommand('copy')) throw new Error('Copy failed'); }
      result.classList.remove('error');
      result.textContent = 'Đã sao chép';
    } catch { result.classList.add('error'); result.textContent = 'Không sao chép được'; }
  });
  document.querySelector('#cancel').addEventListener('click', () => { void refresh('cancel'); });
  document.querySelector('#start').addEventListener('click', () => { document.querySelector('#start').disabled = true; void refresh('start'); });
  void refresh('status'); setInterval(() => { void refresh('status'); },1000);
})();
