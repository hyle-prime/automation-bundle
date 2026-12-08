document.querySelector('#fill').addEventListener('click', async () => {
  const status = document.querySelector('#status');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active browser tab.');
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'operator.student.fill', fields: document.querySelector('#fields').value });
    if (!response) throw new Error('Open the official student verification form first.');
    status.textContent = response.message;
  } catch (error) { status.textContent = error.message; }
});
