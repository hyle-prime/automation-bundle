async function copyText(text) {
  const value = String(text || '');
  if (!value) {
    throw new Error('No text is available to copy.');
  }

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch (error) {
      // Fall back to the DOM copy path below.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();

  const copied = document.execCommand('copy');
  textarea.remove();

  if (!copied) {
    throw new Error('Clipboard copy was blocked.');
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    message?.action !== 'SAF_OFFSCREEN_COPY_TO_CLIPBOARD'
    || message?.target !== 'clipboard-offscreen'
  ) {
    return false;
  }

  copyText(message.text).then(() => {
    sendResponse({ ok: true });
  }).catch((error) => {
    sendResponse({ ok: false, error: error.message || 'Clipboard copy failed.' });
  });
  return true;
});
