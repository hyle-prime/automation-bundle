// ============================================================
// config.js — Shared configuration
// Loaded via importScripts('config.js') in background.js
// Loaded as first content script before content.js
// ============================================================

// Use var (not const/let) so it is accessible in service worker
// global scope after importScripts() and in content script global scope.
var CONFIG = {

  // Local server endpoint — use 127.0.0.1 explicitly, NOT "localhost".
  // On Windows 11/some Win10 systems "localhost" resolves to ::1 (IPv6) first
  // while the server only binds to 127.0.0.1 (IPv4), causing ALL fetches to fail.
  serverUrl: 'http://127.0.0.1:3000/save',

  launch: {
    tabCount: 6,
    // ★ ADJUST: list of URLs to open (repeat same URL for multiple tabs)
    urls: [
      'https://chkr.cc/',
      'https://chkr.cc/',
      'https://chkr.cc/',
      'https://chkr.cc/',
      'https://chkr.cc/',
      'https://chkr.cc/',
    ],
    tabDelayMs: 700,   // ms delay between opening each tab
  },

  timing: {
    defaultTimeoutMs:  20000,  // general element wait timeout
    modalTimeoutMs:    20000,  // how long to wait for modal to appear
    fieldTimeoutMs:    15000,  // how long to wait for each form field
    afterClickMs:        300,  // delay after clicking a button
    afterSubmitMs:       500,  // delay after clicking submit/generate
  },

  selectors: {
    // ★ ADJUST if the site changes its modal-trigger button
    modalTrigger: [
      'button.rn-btn[data-bs-toggle="modal"][data-bs-target="#bin-generator"]',
      '.rn-btn[data-bs-toggle="modal"][data-bs-target="#bin-generator"]',
      '[data-bs-toggle="modal"][data-bs-target="#bin-generator"]',
      '#home button.rn-btn',
    ],

    // ★ ADJUST if the modal element ID/class changes
    modalRoot: [
      '#bin-generator.modal.show',
      '#bin-generator.show',
      '#bin-generator',
      '.modal.show',
      '[role="dialog"][aria-modal="true"]',
    ],

    // ★ ADJUST: candidate selectors for the submit/generate button inside the modal
    submitInModal: [
      '#bin-generator button[type="submit"]',
      '#bin-generator a.rn-btn',
      '#bin-generator .rn-btn',
      '.modal.show button[type="submit"]',
      '.modal.show a.rn-btn',
      '.modal.show .rn-btn',
    ],

    // ★ ADJUST if the start button selector changes
    startButton: [
      '#start',
      'button#start',
      '[id="start"]',
    ],
  },

  // Keyword fallback used to identify the submit button when selectors fail
  submitButtonText: ['generate', 'gen', 'submit', 'create', 'ok'],

  // ★ ADJUST: form fields to fill inside the modal
  fillFields: [
    {
      key:   'bin',
      label: 'BIN',
      value: '62628001',   // ★ ADJUST: your desired BIN prefix
      selectors: [
        '#bin',
        'input[placeholder="62443101557"]',
        '#bin-generator input[type="text"]',
      ],
    },
    {
      key:   'month',
      label: 'Month',
      value: '',           // empty = leave at site default / random
      selectors: [
        '#month',
        'select[name="month"]',
        '#bin-generator select:nth-of-type(1)',
      ],
    },
    {
      key:   'year',
      label: 'Year',
      value: '2034',       // ★ ADJUST: expiry year
      selectors: [
        '#year',
        'select[name="year"]',
        '#bin-generator select:nth-of-type(2)',
      ],
    },
    {
      key:   'cvv',
      label: 'CVV',
      value: '',           // empty = random CVV
      selectors: [
        '#cvv',
        'input[placeholder*="Leave blank"]',
        '#bin-generator input[type="number"]:nth-of-type(1)',
      ],
    },
    {
      key:   'quantity',
      label: 'Quantity',
      value: '300',        // ★ ADJUST: number of cards to generate
      selectors: [
        '#quantity',
        'input[name="quantity"]',
        '#bin-generator input[type="number"]:nth-of-type(2)',
      ],
    },
  ],

  scraper: {
    // ★ ADJUST: CSS selector of the element that receives live result rows
    resultsContainerSelector: '#liveResults',

    // ★ ADJUST: how to detect that a row is a "Live" result
    // The scraper looks for a <tag> element whose inline style contains
    // `style` and whose text includes `text`.
    liveIndicator: {
      tag:   'b',
      style: 'color:#20b27c',
      text:  'Live',
    },
  },

  // ★ ADJUST if the site changes its result text format
  // Matches:  cardNumber | month | year | cvv  (spaces around | are optional)
  // Example:  4111111111111111|01|2034|123   or   4111111111111111 | 01 | 2034 | 123
  // CVV is 3-4 digits (standard); year is 2 or 4 digits.
  resultRegex: /(\d{13,19})\s*\|\s*(\d{1,2})\s*\|\s*(\d{2,4})\s*\|\s*(\d{3,4})/,

  debug: true,
};
