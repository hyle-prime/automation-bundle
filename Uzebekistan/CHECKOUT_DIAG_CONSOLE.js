/*
  CHECKOUT DIAG (fixed + compact)
  Paste ALL of this into DevTools Console (top page OR Stripe iframe context).

  After run:
    - Downloads checkout-diag.json automatically
    - Prints a SHORT summary you can paste in chat
    - Full report: window.__CHECKOUT_DIAG__
    - Full JSON string: window.__CHECKOUT_DIAG_JSON__

  Manual download again:
    window.__CHECKOUT_DIAG_DOWNLOAD__()

  Watch race (province rebuild):
    await window.__CHECKOUT_DIAG_WATCH__(8000)
*/
(() => {
  function t(v, n) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n || 200);
  }
  function vis(el) {
    try {
      if (!el || el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      var s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
      return !!(el.getClientRects() && el.getClientRects().length);
    } catch (e) { return false; }
  }
  function esc(v) {
    return (window.CSS && CSS.escape) ? CSS.escape(String(v)) : String(v).replace(/"/g, '\\"');
  }
  function selOf(el) {
    if (!el) return '';
    if (el.id) return '#' + esc(el.id);
    var tag = el.tagName.toLowerCase();
    var name = el.getAttribute('name');
    if (name) return tag + '[name="' + esc(name) + '"]';
    var ac = el.getAttribute('autocomplete');
    if (ac) return tag + '[autocomplete="' + esc(ac) + '"]';
    return tag;
  }
  function labels(el) {
    var out = [];
    try {
      if (el.labels) for (var i = 0; i < el.labels.length; i++) out.push(t(el.labels[i].innerText || el.labels[i].textContent, 80));
    } catch (e) {}
    if (el.id) {
      try {
        var ls = document.querySelectorAll('label[for="' + esc(el.id) + '"]');
        for (var j = 0; j < ls.length; j++) out.push(t(ls[j].innerText || ls[j].textContent, 80));
      } catch (e2) {}
    }
    var al = el.getAttribute('aria-label');
    if (al) out.push(t(al, 80));
    return out.filter(Boolean).slice(0, 5);
  }
  function maskCard(v) {
    var d = String(v || '').replace(/\D/g, '');
    if (!d) return { empty: true, length: 0 };
    return { empty: false, length: d.length, masked: d.slice(0, 6) + '...' + d.slice(-4) };
  }
  function valOf(el, key) {
    if (!el) return null;
    var tag = el.tagName.toLowerCase();
    var type = String(el.type || '').toLowerCase();
    if (key === 'cardNumber') return Object.assign({ kind: 'card' }, maskCard(el.value));
    if (key === 'cardCvc') return { kind: 'cvc', empty: !String(el.value || ''), length: String(el.value || '').length };
    if (tag === 'select') {
      var opt = el.selectedOptions && el.selectedOptions[0];
      return {
        kind: 'select',
        selectedIndex: el.selectedIndex,
        value: t(el.value, 120),
        text: t(opt ? opt.text : '', 120),
        optionCount: el.options ? el.options.length : 0
      };
    }
    return { kind: type || 'text', value: t(el.value, 120), empty: !t(el.value, 1) };
  }
  function optionsOf(el) {
    if (!el || el.tagName !== 'SELECT') return null;
    var arr = [];
    var opts = el.options || [];
    var max = Math.min(opts.length, 120);
    for (var i = 0; i < max; i++) {
      arr.push({
        i: i,
        value: t(opts[i].value, 100),
        text: t(opts[i].text, 120),
        selected: !!opts[i].selected,
        disabled: !!opts[i].disabled
      });
    }
    return arr;
  }
  function describe(el, key) {
    if (!el) return null;
    var cls = t(el.className, 180);
    return {
      key: key || '',
      selector: selOf(el),
      tag: el.tagName.toLowerCase(),
      type: String(el.type || ''),
      id: el.id || '',
      name: el.getAttribute('name') || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      placeholder: el.getAttribute('placeholder') || '',
      disabled: !!el.disabled,
      readOnly: !!el.readOnly,
      required: !!el.required,
      ariaInvalid: el.getAttribute('aria-invalid') || '',
      ariaDisabled: el.getAttribute('aria-disabled') || '',
      visible: vis(el),
      className: cls,
      labels: labels(el),
      value: valOf(el, key),
      options: optionsOf(el)
    };
  }
  function first(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      try {
        var list = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < list.length; j++) {
          if (vis(list[j]) && !list[j].disabled) return list[j];
        }
        if (list[0]) return list[0];
      } catch (e) {}
    }
    return null;
  }
  function mapFields(map) {
    var out = {};
    Object.keys(map).forEach(function (key) {
      var el = first(map[key]);
      out[key] = { found: !!el, element: describe(el, key) };
    });
    return out;
  }

  var href = String(location.href || '');
  var isStripe = /js\.stripe\.com/i.test(href) || /elements-inner-(address|payment|link)/i.test(href);

  var TOP = {
    cardNumber: ['#cardNumber', 'input[name="cardNumber"]', 'input[autocomplete="cc-number"]'],
    cardExpiry: ['#cardExpiry', 'input[name="cardExpiry"]', 'input[autocomplete="cc-exp"]'],
    cardCvc: ['#cardCvc', 'input[name="cardCvc"]', 'input[autocomplete="cc-csc"]'],
    fullName: ['#billingName', 'input[name="billingName"]', 'input[autocomplete="cc-name"]'],
    country: ['#billingCountry', 'select[name="billingCountry"]', 'select[autocomplete="billing country"]'],
    state: [
      '#billingAdministrativeArea',
      'select[name="billingAdministrativeArea"]',
      'input[name="billingAdministrativeArea"]',
      'select[autocomplete="billing address-level1"]',
      'input[autocomplete="billing address-level1"]'
    ],
    city: ['#billingLocality', 'input[name="billingLocality"]'],
    address1: ['#billingAddressLine1', 'input[name="billingAddressLine1"]'],
    address2: ['#billingAddressLine2', 'input[name="billingAddressLine2"]'],
    postalCode: ['#billingPostalCode', 'input[name="billingPostalCode"]'],
    email: ['#email', 'input[name="email"]', 'input[type="email"]']
  };

  var IFRAME = {
    cardNumber: ['input[name="cardnumber"]', 'input[autocomplete="cc-number"]', '#Field-numberInput'],
    cardExpiry: ['input[name="exp-date"]', 'input[autocomplete="cc-exp"]', '#Field-expiryInput'],
    cardCvc: ['input[name="cvc"]', 'input[autocomplete="cc-csc"]', '#Field-cvcInput'],
    fullName: ['#billingAddress-nameInput', 'input[name="name"]'],
    country: ['#billingAddress-countryInput', 'select[name="country"]'],
    state: [
      '#billingAddress-administrativeAreaInput',
      'select[name="administrativeArea"]',
      'input[name="administrativeArea"]',
      'select[autocomplete="billing address-level1"]',
      'input[autocomplete="billing address-level1"]'
    ],
    city: ['#billingAddress-localityInput', 'input[name="locality"]'],
    address1: ['#billingAddress-addressLine1Input', 'input[name="addressLine1"]'],
    address2: ['#billingAddress-addressLine2Input', 'input[name="addressLine2"]'],
    postalCode: ['#billingAddress-postalCodeInput', 'input[name="postalCode"]'],
    email: ['input[type="email"]', 'input[name="email"]']
  };

  function provinceLike() {
    var nodes = document.querySelectorAll('input, select, [role="combobox"]');
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var hay = (
        (el.id || '') + ' ' +
        (el.name || '') + ' ' +
        (el.getAttribute('autocomplete') || '') + ' ' +
        (el.getAttribute('aria-label') || '') + ' ' +
        (el.getAttribute('placeholder') || '') + ' ' +
        labels(el).join(' ')
      ).toLowerCase();
      if (/province|state|region|administrative|address-level1|oblast|viloyat/.test(hay)) {
        out.push(describe(el, 'province-like'));
      }
    }
    return out;
  }

  function disabledLike(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (String(el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return true;
    var cls = String(el.className || '').toLowerCase();
    return cls.indexOf('submitbutton--incomplete') >= 0
      || cls.indexOf('is-disabled') >= 0
      || cls.indexOf('btn-disabled') >= 0
      || /(^|\s)disabled(\s|$)/.test(cls);
  }

  function submitish(el) {
    var label = (
      (el.innerText || '') + ' ' +
      (el.textContent || '') + ' ' +
      (el.value || '') + ' ' +
      (el.getAttribute('aria-label') || '')
    ).toLowerCase();
    var type = String(el.getAttribute('type') || el.type || '').toLowerCase();
    if (type === 'submit') return true;
    return /pay|subscribe|checkout|purchase|buy|order|confirm|continue|thanh toan|thanh toán/.test(label);
  }

  function submits() {
    var nodes = document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]');
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!submitish(el) && String(el.getAttribute('type') || '').toLowerCase() !== 'submit') continue;
      var cls = t(el.className, 180);
      var label = t(el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '', 100);
      var score = 0;
      var low = label.toLowerCase();
      if (String(el.getAttribute('type') || '').toLowerCase() === 'submit') score += 40;
      if (low.indexOf('pay') >= 0) score += 20;
      if (low.indexOf('subscribe') >= 0) score += 16;
      if (low.indexOf('checkout') >= 0) score += 12;
      if (!disabledLike(el)) score += 10;
      if (vis(el)) score += 8;
      if (cls.toLowerCase().indexOf('submitbutton--incomplete') >= 0) score -= 15;
      out.push({
        selector: selOf(el),
        text: label,
        className: cls,
        visible: vis(el),
        disabled: !!el.disabled,
        ariaDisabled: el.getAttribute('aria-disabled') || '',
        disabledLike: disabledLike(el),
        incompleteClass: cls.toLowerCase().indexOf('submitbutton--incomplete') >= 0,
        score: score
      });
    }
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  function alerts() {
    var sels = ['[role="alert"]', '[aria-live="assertive"]', '[aria-live="polite"]', '[class*="Error"]', '[class*="error"]'];
    var out = [];
    var seen = [];
    for (var s = 0; s < sels.length; s++) {
      try {
        var list = document.querySelectorAll(sels[s]);
        for (var i = 0; i < list.length; i++) {
          var el = list[i];
          if (seen.indexOf(el) >= 0) continue;
          seen.push(el);
          var text = t(el.innerText || el.textContent || '', 180);
          if (!text || text.length < 2) continue;
          if (!vis(el) && !/error|invalid|required|missing/i.test(text)) continue;
          out.push({ selector: selOf(el), text: text, visible: vis(el) });
        }
      } catch (e) {}
    }
    return out.slice(0, 30);
  }

  function iframes() {
    if (isStripe) return [];
    var list = document.querySelectorAll('iframe');
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      var src = f.getAttribute('src') || f.src || '';
      var name = f.getAttribute('name') || '';
      var title = f.getAttribute('title') || '';
      var hay = (src + ' ' + name + ' ' + title).toLowerCase();
      var purpose = 'unknown';
      if (hay.indexOf('elements-inner-payment') >= 0 || hay.indexOf('card') >= 0) purpose = 'payment';
      if (hay.indexOf('elements-inner-address') >= 0 || hay.indexOf('address') >= 0 || hay.indexOf('billing') >= 0) purpose = 'address';
      if (hay.indexOf('3ds') >= 0 || hay.indexOf('challenge') >= 0) purpose = '3ds';
      out.push({
        index: i,
        purpose: purpose,
        src: t(src, 250),
        name: t(name, 80),
        title: t(title, 80),
        visible: vis(f)
      });
    }
    return out;
  }

  function stateHint(stateField) {
    if (!stateField || !stateField.element) {
      return { status: 'missing-control', note: 'No province/state control in this context' };
    }
    var el = stateField.element;
    if (el.tag !== 'select') {
      return {
        status: el.value && el.value.empty === false ? 'input-has-value' : 'input-empty',
        note: 'Province control is ' + el.tag,
        value: el.value
      };
    }
    var opts = el.options || [];
    var selected = null;
    for (var i = 0; i < opts.length; i++) if (opts[i].selected) selected = opts[i];
    var empty = !selected || !selected.value || /select|province|state|region|choose/i.test(selected.text || '');
    var real = [];
    for (var j = 0; j < opts.length; j++) {
      if (opts[j].value && !/select|province|state|region|choose/i.test(opts[j].text || '')) {
        real.push(opts[j]);
      }
    }
    return {
      status: empty ? 'select-empty-or-placeholder' : 'select-has-value',
      selected: selected,
      realOptionCount: real.length,
      sampleRealOptions: real.slice(0, 30),
      note: empty
        ? 'Province SELECT still empty/placeholder'
        : 'Province SELECT has a value'
    };
  }

  function build() {
    var fields = mapFields(isStripe ? IFRAME : TOP);
    var submitButtons = submits();
    var stateMatchHint = stateHint(fields.state);
    var frameList = iframes();
    var mode = 'unknown';
    if (isStripe) {
      if (/elements-inner-address/i.test(href)) mode = 'iframe-address';
      else if (/elements-inner-payment/i.test(href)) mode = 'iframe-payment';
      else mode = 'iframe-unknown';
    } else if (fields.cardNumber && fields.cardNumber.found) mode = 'top-page';
    else if (frameList.length) mode = 'iframe-host';

    var best = submitButtons[0] || null;
    var hyps = [];
    if (!best) {
      hyps.push('submit-not-found in this context');
    } else if (best.disabledLike || best.incompleteClass) {
      hyps.push('submit-disabled/incomplete: ' + best.text);
    } else {
      hyps.push('submit-looks-ready: ' + best.text);
    }
    if (stateMatchHint.status === 'missing-control') hyps.push('province-control-missing');
    if (stateMatchHint.status === 'select-empty-or-placeholder') hyps.push('province-not-selected');
    if (stateMatchHint.status === 'input-empty') hyps.push('province-input-empty');
    if (fields.state && fields.state.element && fields.state.element.tag === 'select' && (fields.state.element.options || []).length <= 1) {
      hyps.push('province-options-not-ready');
    }
    if (!isStripe && frameList.some(function (f) { return f.purpose === 'address' || f.purpose === 'payment'; })) {
      hyps.push('also-run-inside-stripe-iframe-context');
    }

    return {
      schemaVersion: 2,
      collectedAt: new Date().toISOString(),
      context: {
        href: t(href, 400),
        title: t(document.title, 160),
        readyState: document.readyState,
        isStripeFrame: isStripe,
        fillModeGuess: mode
      },
      fields: fields,
      provinceLikeFields: provinceLike(),
      stateMatchHint: stateMatchHint,
      submitButtons: submitButtons,
      bestSubmit: best,
      validationMessages: alerts(),
      iframes: frameList,
      readiness: {
        paymentPresent: !!(fields.cardNumber && fields.cardNumber.found && fields.cardExpiry && fields.cardExpiry.found && fields.cardCvc && fields.cardCvc.found),
        countryFound: !!(fields.country && fields.country.found),
        countryValue: fields.country && fields.country.element ? fields.country.element.value : null,
        stateFound: !!(fields.state && fields.state.found),
        stateValue: fields.state && fields.state.element ? fields.state.element.value : null,
        stateLooksSelected: stateMatchHint.status === 'select-has-value' || stateMatchHint.status === 'input-has-value',
        submitFound: !!best,
        submitReady: !!(best && !best.disabledLike && best.visible)
      },
      hypotheses: hyps,
      extensionHints: {
        stripeAutoFillRunning: !!window.__stripeAutoFillRunning
      }
    };
  }

  function summaryText(report) {
    var lines = [];
    lines.push('CHECKOUT_DIAG summary');
    lines.push('mode=' + report.context.fillModeGuess + ' stripeFrame=' + report.context.isStripeFrame);
    lines.push('url=' + report.context.href);
    lines.push('country=' + JSON.stringify(report.readiness.countryValue));
    lines.push('state=' + JSON.stringify(report.readiness.stateValue));
    lines.push('stateHint=' + report.stateMatchHint.status + ' | ' + report.stateMatchHint.note);
    if (report.stateMatchHint.sampleRealOptions) {
      lines.push('provinceOptions=' + report.stateMatchHint.sampleRealOptions.slice(0, 12).map(function (o) {
        return (o.value || '') + '/' + (o.text || '');
      }).join(' || '));
    }
    lines.push('submit=' + (report.bestSubmit
      ? (report.bestSubmit.text + ' disabledLike=' + report.bestSubmit.disabledLike + ' incomplete=' + report.bestSubmit.incompleteClass + ' visible=' + report.bestSubmit.visible)
      : 'NONE'));
    lines.push('hypotheses=' + report.hypotheses.join(' | '));
    if (report.validationMessages && report.validationMessages.length) {
      lines.push('alerts=' + report.validationMessages.slice(0, 5).map(function (m) { return m.text; }).join(' || '));
    }
    if (report.iframes && report.iframes.length) {
      lines.push('iframes=' + report.iframes.map(function (f) { return f.purpose + ':' + f.visible; }).join(', '));
    }
    return lines.join('\n');
  }

  function download(report) {
    var json = JSON.stringify(report, null, 2);
    try {
      var blob = new Blob([json], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'checkout-diag-' + Date.now() + '.json';
      a.style.display = 'none';
      document.documentElement.appendChild(a);
      a.click();
      setTimeout(function () {
        URL.revokeObjectURL(url);
        a.remove();
      }, 1000);
      return true;
    } catch (e) {
      return false;
    }
  }

  function publish(report) {
    var json = JSON.stringify(report, null, 2);
    var summary = summaryText(report);
    window.__CHECKOUT_DIAG__ = report;
    window.__CHECKOUT_DIAG_JSON__ = json;
    window.__CHECKOUT_DIAG_SUMMARY__ = summary;

    console.log('%c[CHECKOUT_DIAG] OK', 'color:#16a34a;font-weight:bold');
    console.log(summary);
    console.log('Full object: window.__CHECKOUT_DIAG__');
    console.log('Summary copy: copy(window.__CHECKOUT_DIAG_SUMMARY__)');
    console.log('JSON copy: copy(window.__CHECKOUT_DIAG_JSON__)');
    console.log('Download again: window.__CHECKOUT_DIAG_DOWNLOAD__()');

    var dl = download(report);
    console.log(dl ? 'Downloaded checkout-diag-*.json' : 'Auto-download blocked; use copy(...) or DOWNLOAD()');

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(summary);
      }
    } catch (e) {}

    return report;
  }

  window.__CHECKOUT_DIAG_RUN__ = function () {
    return publish(build());
  };

  window.__CHECKOUT_DIAG_DOWNLOAD__ = function () {
    var report = window.__CHECKOUT_DIAG__ || build();
    download(report);
    return true;
  };

  window.__CHECKOUT_DIAG_WATCH__ = function (ms, step) {
    ms = Math.max(1000, Number(ms) || 8000);
    step = Math.max(100, Number(step) || 400);
    var samples = [];
    var start = Date.now();
    console.log('[CHECKOUT_DIAG] watching ' + ms + 'ms');
    return new Promise(function (resolve) {
      var timer = setInterval(function () {
        var r = build();
        samples.push({
          at: new Date().toISOString(),
          state: r.stateMatchHint.status,
          stateValue: r.readiness.stateValue,
          submitReady: r.readiness.submitReady,
          submitText: r.bestSubmit ? r.bestSubmit.text : null
        });
        if (Date.now() - start >= ms) {
          clearInterval(timer);
          var finalReport = build();
          finalReport.watch = { durationMs: ms, intervalMs: step, samples: samples };
          resolve(publish(finalReport));
        }
      }, step);
    });
  };

  return window.__CHECKOUT_DIAG_RUN__();
})();
