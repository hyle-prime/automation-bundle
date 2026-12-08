// popup.js — Popup UI logic

// Default values mirroring config.js
const DEFAULTS = {
  bin:      '62628001',
  month:    '',
  year:     '2034',
  cvv:      '',
  quantity: '300',
  tabCount: '6',
};

const $ = (id) => document.getElementById(id);

// ── Load saved settings on popup open ────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  const { uiSettings } = await chrome.storage.local.get('uiSettings');
  const s = Object.assign({}, DEFAULTS, uiSettings || {});

  $('bin').value      = s.bin;
  $('month').value    = s.month;
  $('year').value     = s.year;
  $('cvv').value      = s.cvv;
  $('quantity').value = s.quantity;
  $('tabCount').value = s.tabCount;
});

// ── Start button ──────────────────────────────────────────────────────────────
$('startBtn').addEventListener('click', async () => {
  const s = {
    bin:      $('bin').value.trim(),
    month:    $('month').value,
    year:     $('year').value,
    cvv:      $('cvv').value.trim(),
    quantity: $('quantity').value.trim() || DEFAULTS.quantity,
    tabCount: $('tabCount').value.trim() || DEFAULTS.tabCount,
    mode:     'website' // Mode tạo từ website
  };

  // Basic validation
  if (!s.bin) {
    setStatus('❌ Vui lòng nhập BIN.', 'err');
    return;
  }

  const btn = $('startBtn');
  btn.disabled = true;
  setStatus('Đang khởi động…', '');

  // Persist settings so content scripts can read them
  await chrome.storage.local.set({ uiSettings: s });

  chrome.runtime.sendMessage({ type: 'START_AUTOMATION', settings: s }, (res) => {
    btn.disabled = false;
    if (chrome.runtime.lastError) {
      setStatus('❌ ' + chrome.runtime.lastError.message, 'err');
      return;
    }
    if (res && res.ok) {
      setStatus(`✅ Đã mở ${s.tabCount} tab(s)`, 'ok');
    } else {
      setStatus('❌ ' + (res?.error || 'Lỗi không xác định'), 'err');
    }
  });
});

// ── Start from Python ────────────────────────────────────────────────────────
$('startPythonBtn').addEventListener('click', async () => {
  const btn = $('startPythonBtn');
  btn.disabled = true;
  setStatus('Đang thiết lập để mỗi tab tự động sinh bộ thẻ riêng...', '');

  try {
    const s = {
      tabCount: $('tabCount').value.trim() || DEFAULTS.tabCount,
      mode: 'python'
    };

    // Persist settings
    await chrome.storage.local.set({ uiSettings: s });

    setStatus('Đang mở tab…', '');
    chrome.runtime.sendMessage({ type: 'START_AUTOMATION', settings: s }, (res) => {
      btn.disabled = false;
      if (chrome.runtime.lastError) {
        setStatus('❌ ' + chrome.runtime.lastError.message, 'err');
        return;
      }
      if (res && res.ok) {
        setStatus(`✅ Đã mở ${s.tabCount} tab. Các tab đang tự load thẻ từ Python.`, 'ok');
      } else {
        setStatus('❌ ' + (res?.error || 'Lỗi không xác định'), 'err');
      }
    });

  } catch (err) {
    btn.disabled = false;
    setStatus('❌ Lỗi: ' + err.message, 'err');
  }
});

function setStatus(text, cls) {
  const el = $('status');
  el.textContent = text;
  el.className   = cls || '';
}
