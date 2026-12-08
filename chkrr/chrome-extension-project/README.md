# Demo Modal Automation + Live Scraper — Chrome Extension MV3

Converts the original Tampermonkey script into a fully functional
Chrome Extension (Manifest V3) that auto-opens tabs, fills the modal
on **chkr.cc**, starts the checker, scrapes live results, and writes
them to `results.txt` via a local Node.js server.

---

## Project Structure

```
chrome-extension-project/
├── manifest.json    MV3 extension manifest
├── config.js        All configurable settings (shared by background + content)
├── background.js    Service worker: opens tabs, routes results → server
├── content.js       DOM automation + MutationObserver scraper (injected into chkr.cc)
├── server.js        Local HTTP server — writes results.txt
├── results.txt      Output file (auto-created by the server)
└── README.md
```

---

## Prerequisites

| Requirement | Notes |
|-------------|-------|
| **Node.js** | https://nodejs.org/ — LTS version recommended |
| **Google Chrome** | Any recent version |

---

## Setup & Usage

### Step 1 — Start the local server

Open a terminal in this folder and run:

```bash
node server.js
```

Expected output:
```
[Server] Running at http://localhost:3000
[Server] Results file : …\results.txt
[Server] Endpoint     : POST http://localhost:3000/save
[Server] Health check : GET  http://localhost:3000/
```

Leave this terminal open while the extension is running.

---

### Step 2 — Load the extension in Chrome

1. Open **`chrome://extensions`** in Chrome.
2. Enable **Developer Mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the **`chrome-extension-project/`** folder.
5. The extension icon (puzzle piece) appears in the toolbar.

---

### Step 3 — Run the automation

1. Click the **extension icon** in the Chrome toolbar.
2. **6 tabs** open automatically at `https://chkr.cc/`.
3. Each tab automatically:
   - Clicks the modal-trigger button.
   - Fills BIN, Month, Year, CVV, Quantity from `config.js`.
   - Clicks the Generate / Submit button.
   - Clicks the Start button.
   - Watches `#liveResults` with a MutationObserver.
4. Each **Live** result is extracted, deduplicated, and POSTed to the server.
5. The server appends each unique result to `results.txt`:

```
4111111111111111|01/34|123
5500005555555559|06/34|456
...
```

---

## Checking Results

| What | Where |
|------|-------|
| Background service worker logs | `chrome://extensions` → click the **"service worker"** link under the extension |
| Content script logs | Open **DevTools (F12)** in any automation tab → **Console** |
| Server logs | The terminal where `node server.js` is running |
| Results file | `results.txt` in this folder |
| Server health | `GET http://localhost:3000/` |

---

## Customization (`config.js`)

All tunable settings are in `config.js`. No other files need to be edited
for typical adjustments.

| Setting | Description |
|---------|-------------|
| `launch.tabCount` | Number of tabs to open simultaneously |
| `launch.urls` | Target URLs (repeat the same URL for multiple tabs) |
| `launch.tabDelayMs` | Delay (ms) between opening each tab |
| `fillFields[n].value` | Mock data for each form field |
| `selectors.modalTrigger` | CSS selectors for the button that opens the modal |
| `selectors.modalRoot` | CSS selectors identifying the modal element |
| `selectors.submitInModal` | CSS selectors for the submit / generate button |
| `selectors.startButton` | CSS selectors for the Start button |
| `scraper.resultsContainerSelector` | Selector for the live-results container (`#liveResults`) |
| `scraper.liveIndicator` | How to detect a "Live" row (tag + inline-style + text) |
| `resultRegex` | Regex that parses `card\|month\|year\|cvv` from result text |
| `serverUrl` | Local server endpoint (default `http://localhost:3000/save`) |

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `❌ Cannot reach local server` | Run `node server.js` first. Check firewall. |
| Automation doesn't start after tabs open | Open DevTools in a tab → Console. Check for selector errors. |
| Modal trigger not found | Inspect the page, find the correct button, update `CONFIG.selectors.modalTrigger`. |
| Submit button not found | Update `CONFIG.selectors.submitInModal` or add the text to `CONFIG.submitButtonText`. |
| Results container not found | Inspect the page after Start is clicked; update `CONFIG.scraper.resultsContainerSelector`. |
| Results not parsed (Live but no data) | Inspect a result row in DevTools → update `CONFIG.resultRegex`. |
| Port 3000 already in use | Change `PORT` in `server.js` **and** `serverUrl` in `config.js`. |
| Extension not updating after editing | Go to `chrome://extensions` → click the **↺ refresh** icon on the extension card. |

---

## Architecture Overview

```
[User clicks icon]
      │
      ▼
background.js  ──chrome.tabs.create()──►  Tab 1…6 (chkr.cc)
      │                                        │
      │◄── CONTENT_READY ─────────────────────┤  (content.js loaded)
      │                                        │
      │─── AUTO_RUN {slot} ──────────────────►│
      │                                        │  runAutomation()
      │                                        │    click modal trigger
      │                                        │    fill fields
      │                                        │    click submit
      │                                        │    click start
      │                                        │    MutationObserver on #liveResults
      │◄── RESULT_FOUND {payload} ────────────┤  (new Live row detected)
      │
      │  dedup via chrome.storage.local
      │
      │──fetch POST /save──►  server.js
                                 │
                                 ▼
                           results.txt  (append)
```
