/*
  Paste this entire file into the browser DevTools Console on the new checkout page.

  It creates:
    window.__NEW_SITE_FIELD_REPORT__
    window.__NEW_SITE_FIELD_REPORT_JSON__

  It also tries to copy the JSON report to the clipboard. If clipboard copy fails,
  run this manually in the console:
    copy(window.__NEW_SITE_FIELD_REPORT_JSON__)

  Privacy note:
    This collector intentionally avoids dumping full field values. It records only
    metadata such as selectors, labels, autocomplete attributes, visibility, and
    value length/empty state.
*/
(() => {
  const FIELD_SELECTOR = [
    'input',
    'select',
    'textarea',
    '[contenteditable="true"]',
    '[role="textbox"]',
    '[role="combobox"]'
  ].join(',');

  const ACTION_SELECTOR = [
    'button',
    'input[type="button"]',
    'input[type="submit"]',
    'input[type="reset"]',
    '[role="button"]',
    'a[href]'
  ].join(',');

  const nowIso = new Date().toISOString();
  const seenRoots = new WeakSet();

  function textOf(value, max = 240) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function toArray(list) {
    return Array.prototype.slice.call(list || []);
  }

  function rectInfo(el) {
    try {
      const rect = el.getBoundingClientRect();
      return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        top: Math.round(rect.top),
        left: Math.round(rect.left),
        bottom: Math.round(rect.bottom),
        right: Math.round(rect.right)
      };
    } catch (error) {
      return null;
    }
  }

  function isVisible(el) {
    try {
      if (!el || !(el instanceof Element)) return false;
      if (el.hidden) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rects = el.getClientRects();
      return rects && rects.length > 0;
    } catch (error) {
      return false;
    }
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
    return String(value).replace(/["\\#.:,[\]>+~*'=()\s]/g, '\\$&');
  }

  function uniqueSelector(el, root = document) {
    if (!el || !(el instanceof Element)) return '';
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute('id');
    if (id) {
      const selector = `#${cssEscape(id)}`;
      try {
        if (root.querySelectorAll(selector).length === 1) return selector;
      } catch (error) {}
    }

    const attrs = ['name', 'autocomplete', 'aria-label', 'placeholder', 'data-testid', 'data-test', 'data-cy'];
    for (const attr of attrs) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      const selector = `${tag}[${attr}="${cssEscape(value)}"]`;
      try {
        if (root.querySelectorAll(selector).length === 1) return selector;
      } catch (error) {}
    }

    const parts = [];
    let current = el;
    while (current && current instanceof Element && current !== root && current !== document.documentElement) {
      const currentTag = current.tagName.toLowerCase();
      const currentId = current.getAttribute('id');
      if (currentId) {
        parts.unshift(`${currentTag}#${cssEscape(currentId)}`);
        break;
      }

      const parent = current.parentElement;
      if (!parent) {
        parts.unshift(currentTag);
        break;
      }

      const siblings = toArray(parent.children).filter((item) => item.tagName === current.tagName);
      if (siblings.length <= 1) {
        parts.unshift(currentTag);
      } else {
        parts.unshift(`${currentTag}:nth-of-type(${siblings.indexOf(current) + 1})`);
      }
      current = parent;
    }

    return parts.join(' > ');
  }

  function labelForField(el, root = document) {
    const labels = [];
    try {
      if (el.labels) {
        toArray(el.labels).forEach((label) => labels.push(textOf(label.innerText || label.textContent)));
      }
    } catch (error) {}

    const id = el.getAttribute('id');
    if (id) {
      try {
        root.querySelectorAll(`label[for="${cssEscape(id)}"]`).forEach((label) => {
          labels.push(textOf(label.innerText || label.textContent));
        });
      } catch (error) {}
    }

    let parent = el.parentElement;
    for (let depth = 0; parent && depth < 3; depth += 1) {
      if (parent.tagName && parent.tagName.toLowerCase() === 'label') {
        labels.push(textOf(parent.innerText || parent.textContent));
      }
      parent = parent.parentElement;
    }

    return Array.from(new Set(labels.filter(Boolean))).slice(0, 5);
  }

  function eventTypesFor(el) {
    try {
      if (typeof getEventListeners !== 'function') return [];
      return Object.keys(getEventListeners(el) || {});
    } catch (error) {
      return [];
    }
  }

  function valueSummary(el) {
    const tag = (el.tagName || '').toLowerCase();
    const type = String(el.getAttribute('type') || el.type || '').toLowerCase();

    if (type === 'password') {
      return { intentionallyHidden: true, reason: 'password' };
    }

    if (type === 'checkbox' || type === 'radio') {
      return { checked: Boolean(el.checked) };
    }

    if (tag === 'select') {
      return {
        selectedIndex: el.selectedIndex,
        selectedText: textOf(el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].text : ''),
        optionCount: el.options ? el.options.length : 0
      };
    }

    const value = 'value' in el ? String(el.value || '') : textOf(el.textContent || '');
    return {
      empty: value.length === 0,
      length: value.length,
      last4: value.length > 4 ? value.slice(-4) : ''
    };
  }

  function optionsSummary(el) {
    if (!el || el.tagName !== 'SELECT') return undefined;
    return toArray(el.options).slice(0, 80).map((option, index) => ({
      index,
      value: textOf(option.value, 120),
      text: textOf(option.text, 160),
      disabled: Boolean(option.disabled)
    }));
  }

  function describeField(el, root, rootPath) {
    const tag = (el.tagName || '').toLowerCase();
    const type = String(el.getAttribute('type') || el.type || '').toLowerCase();
    return {
      rootPath,
      selector: uniqueSelector(el, root),
      tag,
      type,
      name: el.getAttribute('name') || '',
      id: el.getAttribute('id') || '',
      className: textOf(el.getAttribute('class') || '', 180),
      placeholder: el.getAttribute('placeholder') || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      inputMode: el.getAttribute('inputmode') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      ariaRequired: el.getAttribute('aria-required') || '',
      role: el.getAttribute('role') || '',
      labels: labelForField(el, root),
      required: Boolean(el.required),
      disabled: Boolean(el.disabled),
      readOnly: Boolean(el.readOnly),
      visible: isVisible(el),
      rect: rectInfo(el),
      value: valueSummary(el),
      options: optionsSummary(el),
      eventTypes: eventTypesFor(el)
    };
  }

  function describeAction(el, root, rootPath) {
    return {
      rootPath,
      selector: uniqueSelector(el, root),
      tag: (el.tagName || '').toLowerCase(),
      type: String(el.getAttribute('type') || el.type || '').toLowerCase(),
      id: el.getAttribute('id') || '',
      name: el.getAttribute('name') || '',
      className: textOf(el.getAttribute('class') || '', 180),
      role: el.getAttribute('role') || '',
      href: el.getAttribute('href') || '',
      text: textOf(el.innerText || el.textContent || el.getAttribute('value') || el.getAttribute('aria-label') || ''),
      ariaLabel: el.getAttribute('aria-label') || '',
      disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
      visible: isVisible(el),
      rect: rectInfo(el),
      eventTypes: eventTypesFor(el)
    };
  }

  function describeForm(form, root, rootPath) {
    return {
      rootPath,
      selector: uniqueSelector(form, root),
      id: form.getAttribute('id') || '',
      name: form.getAttribute('name') || '',
      action: form.getAttribute('action') || '',
      method: form.getAttribute('method') || '',
      visible: isVisible(form),
      rect: rectInfo(form),
      fieldCount: form.querySelectorAll(FIELD_SELECTOR).length,
      actionCount: form.querySelectorAll(ACTION_SELECTOR).length,
      eventTypes: eventTypesFor(form)
    };
  }

  function describeIframe(iframe, root, rootPath, index) {
    const result = {
      rootPath,
      index,
      selector: uniqueSelector(iframe, root),
      id: iframe.getAttribute('id') || '',
      name: iframe.getAttribute('name') || '',
      title: iframe.getAttribute('title') || '',
      className: textOf(iframe.getAttribute('class') || '', 180),
      src: iframe.getAttribute('src') || iframe.src || '',
      sandbox: iframe.getAttribute('sandbox') || '',
      allow: iframe.getAttribute('allow') || '',
      visible: isVisible(iframe),
      rect: rectInfo(iframe),
      canAccessDocument: false,
      suspectedPurpose: ''
    };

    const haystack = `${result.src} ${result.name} ${result.title} ${result.id} ${result.className}`.toLowerCase();
    if (haystack.includes('stripe') || haystack.includes('payment') || haystack.includes('card')) {
      result.suspectedPurpose = 'payment/card iframe';
    } else if (haystack.includes('address') || haystack.includes('billing')) {
      result.suspectedPurpose = 'billing/address iframe';
    } else if (haystack.includes('captcha') || haystack.includes('recaptcha') || haystack.includes('hcaptcha')) {
      result.suspectedPurpose = 'captcha iframe';
    } else if (haystack.includes('3ds') || haystack.includes('challenge') || haystack.includes('auth')) {
      result.suspectedPurpose = 'authentication/challenge iframe';
    }

    try {
      const doc = iframe.contentDocument;
      if (doc && doc.documentElement) {
        result.canAccessDocument = true;
        result.documentTitle = doc.title || '';
        result.documentUrl = doc.location.href;
        result.fieldCount = doc.querySelectorAll(FIELD_SELECTOR).length;
        result.actionCount = doc.querySelectorAll(ACTION_SELECTOR).length;
      }
    } catch (error) {
      result.accessError = String(error && error.message || error);
    }

    return result;
  }

  function collectRoot(root, rootPath) {
    if (!root || seenRoots.has(root)) {
      return { fields: [], actions: [], forms: [], iframes: [], shadowRoots: [] };
    }
    seenRoots.add(root);

    const fields = toArray(root.querySelectorAll(FIELD_SELECTOR)).map((el) => describeField(el, root, rootPath));
    const actions = toArray(root.querySelectorAll(ACTION_SELECTOR)).map((el) => describeAction(el, root, rootPath));
    const forms = toArray(root.querySelectorAll('form')).map((el) => describeForm(el, root, rootPath));
    const iframes = toArray(root.querySelectorAll('iframe')).map((el, index) => describeIframe(el, root, rootPath, index));
    const shadowRoots = [];

    toArray(root.querySelectorAll('*')).forEach((el) => {
      if (el.shadowRoot) {
        const hostSelector = uniqueSelector(el, root);
        const childPath = `${rootPath} >> shadow(${hostSelector})`;
        const child = collectRoot(el.shadowRoot, childPath);
        shadowRoots.push({
          hostSelector,
          rootPath: childPath,
          fieldCount: child.fields.length,
          actionCount: child.actions.length,
          iframeCount: child.iframes.length
        });
        fields.push(...child.fields);
        actions.push(...child.actions);
        forms.push(...child.forms);
        iframes.push(...child.iframes);
        shadowRoots.push(...child.shadowRoots);
      }
    });

    iframes.forEach((frameInfo) => {
      if (!frameInfo.canAccessDocument) return;
      try {
        const iframeEl = root.querySelector(frameInfo.selector);
        const doc = iframeEl && iframeEl.contentDocument;
        if (!doc) return;
        const childPath = `${rootPath} >> iframe(${frameInfo.selector})`;
        const child = collectRoot(doc, childPath);
        fields.push(...child.fields);
        actions.push(...child.actions);
        forms.push(...child.forms);
        iframes.push(...child.iframes);
        shadowRoots.push(...child.shadowRoots);
      } catch (error) {}
    });

    return { fields, actions, forms, iframes, shadowRoots };
  }

  function summarizeLikelyMappings(fields, actions) {
    const fieldScores = fields.map((field) => {
      const haystack = [
        field.selector,
        field.type,
        field.name,
        field.id,
        field.placeholder,
        field.autocomplete,
        field.ariaLabel,
        (field.labels || []).join(' ')
      ].join(' ').toLowerCase();

      const guesses = [];
      const add = (key, score) => guesses.push({ key, score });
      if (/card|cc-number|payment-number|number/.test(haystack)) add('cardNumber', 90);
      if (/exp|expiry|expiration|cc-exp/.test(haystack)) add('cardExpiry', 90);
      if (/cvc|cvv|security|cc-csc/.test(haystack)) add('cardCvc', 90);
      if (/email/.test(haystack)) add('email', 90);
      if (/full.?name|name/.test(haystack)) add('fullName', 70);
      if (/country/.test(haystack)) add('country', 90);
      if (/state|province|region|administrative|address-level1/.test(haystack)) add('stateOrRegion', 85);
      if (/city|locality|address-level2/.test(haystack)) add('city', 85);
      if (/address.*1|line.?1|address-line1|street/.test(haystack)) add('address1', 85);
      if (/address.*2|line.?2|address-line2|apt|suite/.test(haystack)) add('address2', 80);
      if (/postal|zip|postcode/.test(haystack)) add('postalCode', 90);
      guesses.sort((a, b) => b.score - a.score);
      return { field, guesses };
    });

    const bestFields = {};
    fieldScores.forEach(({ field, guesses }) => {
      const best = guesses[0];
      if (!best) return;
      if (!bestFields[best.key] || best.score > bestFields[best.key].score) {
        bestFields[best.key] = {
          score: best.score,
          selector: field.selector,
          rootPath: field.rootPath,
          tag: field.tag,
          type: field.type,
          label: (field.labels || [])[0] || field.placeholder || field.ariaLabel || field.name || field.id || ''
        };
      }
    });

    const likelySubmitButtons = actions
      .map((action) => {
        const haystack = [
          action.selector,
          action.type,
          action.text,
          action.ariaLabel,
          action.id,
          action.name,
          action.className
        ].join(' ').toLowerCase();
        let score = 0;
        if (action.visible) score += 15;
        if (action.disabled) score -= 40;
        if (action.type === 'submit') score += 40;
        if (/pay|submit|checkout|continue|subscribe|place order|complete|donate|confirm/.test(haystack)) score += 35;
        if (/cancel|back|close|edit|change|remove/.test(haystack)) score -= 30;
        return { score, action };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12)
      .map(({ score, action }) => ({
        score,
        selector: action.selector,
        rootPath: action.rootPath,
        text: action.text,
        type: action.type,
        visible: action.visible,
        disabled: action.disabled
      }));

    return { bestFields, likelySubmitButtons };
  }

  const collected = collectRoot(document, 'top');
  const report = {
    createdAt: nowIso,
    page: {
      url: location.href,
      origin: location.origin,
      title: document.title,
      readyState: document.readyState,
      userAgent: navigator.userAgent,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio
      }
    },
    counts: {
      fields: collected.fields.length,
      actions: collected.actions.length,
      forms: collected.forms.length,
      iframes: collected.iframes.length,
      shadowRoots: collected.shadowRoots.length
    },
    likelyMappings: summarizeLikelyMappings(collected.fields, collected.actions),
    fields: collected.fields,
    actions: collected.actions,
    forms: collected.forms,
    iframes: collected.iframes,
    shadowRoots: collected.shadowRoots
  };

  const json = JSON.stringify(report, null, 2);
  window.__NEW_SITE_FIELD_REPORT__ = report;
  window.__NEW_SITE_FIELD_REPORT_JSON__ = json;

  console.log('[NEW_SITE_FIELD_REPORT]', report);
  console.log(json);

  try {
    if (typeof copy === 'function') {
      copy(json);
      console.log('Report copied with DevTools copy().');
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(json).then(
        () => console.log('Report copied with navigator.clipboard.'),
        () => console.log('Clipboard copy failed. Run: copy(window.__NEW_SITE_FIELD_REPORT_JSON__)')
      );
    } else {
      console.log('Run this to copy the report: copy(window.__NEW_SITE_FIELD_REPORT_JSON__)');
    }
  } catch (error) {
    console.log('Clipboard copy failed. Run: copy(window.__NEW_SITE_FIELD_REPORT_JSON__)');
  }
})();
