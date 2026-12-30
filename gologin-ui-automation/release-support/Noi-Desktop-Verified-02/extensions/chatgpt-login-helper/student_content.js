(() => {
  let latest;
  let submitted = false;
  let entryAttempted = false;
  let retryAttempted = false;
  let documentChunks;
  let documentSubmitted = false;
  const documentRequests = new Set();
  let responseSequence = 0, documentSubmissionSequence = 0, documentReviewObserved = false;
  const origins = ['https://services.sheerid.com','https://my.sheerid.com','https://verify.sheerid.com'];
  const identity = () => {
    const u = new URL(location.href); const programId = /^\/verify\/([a-f0-9]{24})(?:\/|$)/i.exec(u.pathname)?.[1]; const verificationId = u.searchParams.get('verificationId');
    return origins.includes(u.origin) && programId && /^[a-f0-9]{24}$/i.test(verificationId || '') ? { programId, verificationId } : null;
  };
  window.addEventListener('operator-student-response', event => {
    try { const data = JSON.parse(event.detail); if (/^[a-f0-9]{24}$/i.test(data.verificationId) && typeof data.step === 'string' && Array.isArray(data.errorIds) && data.errorIds.every(x => typeof x === 'string')) {
      latest = data; responseSequence++;
      if (documentSubmitted && data.verificationId === identity()?.verificationId && data.step === 'pending') documentReviewObserved = true;
    } } catch {}
  });
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const normalize = text => String(text || '').replace(/[\u2018\u2019]/g,"'").replace(/\s+/g,' ').trim();
  const fieldsBySelector = { '#sid-college-name': 'school', '#sid-first-name': 'first_name', '#sid-last-name': 'last_name', '#sid-birthdate__month': 'birth_month', '#sid-birthdate-day': 'birth_day', '#sid-birthdate-year': 'birth_year', '#sid-email': 'email' };
  const formError = (code,field,message) => Object.assign(new Error(message), { code, field });
  const inputReasons = ['student_input_scope_rejected','student_input_sender_rejected','student_input_target_changed',
    'student_input_target_occluded','student_input_frame_occluded','student_input_readonly',
    'student_input_focus_changed','student_input_value_changed','student_input_cancelled','student_input_channel_failed'];
  const inputError = reason => Object.assign(new Error('Form input guard rejected the operation.'), {
    inputReason: inputReasons.includes(reason) ? reason : 'student_input_target_changed'
  });
  const one = selector => { const list = [...document.querySelectorAll(selector)].filter(visible); if (list.length !== 1) throw formError(list.length ? 'student_control_ambiguous' : 'student_control_missing',fieldsBySelector[selector],'Missing or ambiguous form control.'); return list[0]; };
  const fillTargets = new Map();
  let inputSequence = 0;
  let fillSessionId;
  const randomMs = (min,max) => min + Math.floor(Math.random() * (max-min+1));
  const settleField = () => new Promise(resolve => setTimeout(resolve,randomMs(1000,3000)));
  async function compatibilityFormInput(element,action,value,check,onCharacter = () => {},recover = async element => element,validate = () => {},startValue) {
    if (!['fill','click'].includes(action) || action === 'fill' && (typeof value !== 'string' || !value.length || Array.from(value).length > 512 || /[\r\n]/.test(value))) throw new Error('Unsupported form input.');
    const requireTarget = async (expected,allowRecovery = true) => {
      if (!element.isConnected && allowRecovery) element = await recover(element,expected);
      try { await check(); } catch (error) {
        if (!allowRecovery || element.isConnected || error.inputReason !== 'student_input_target_changed') throw error;
        element = await recover(element,expected);
        await check();
      }
      if (!element.isConnected && allowRecovery) { element = await recover(element,expected); await check(); }
      validate(element);
      if (!element.isConnected || !visible(element) || element.disabled || element.readOnly
        || element.getAttribute('aria-disabled') === 'true' || element.closest('[inert]')) throw inputError('student_input_target_changed');
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
      if (!hit || hit !== element && !element.contains(hit)) throw inputError('student_input_target_occluded');
      if (action === 'fill' && document.activeElement !== element) throw inputError('student_input_focus_changed');
      if (action === 'fill' && expected !== null && element.value !== expected) throw inputError('student_input_value_changed');
    };
    if (action === 'click') { await requireTarget(null); element.click(); return; }
    if (!(element instanceof HTMLInputElement)) throw new Error('Unsupported form input.');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
    if (!setter) throw new Error('Form input setter is unavailable.');
    element.focus({ preventScroll: true });
    await requireTarget(startValue ?? null);
    // React-controlled inputs need the native setter and an input notification.
    // These are compatibility DOM events, never represented as trusted input.
    if (startValue === undefined) { setter.call(element,''); element.dispatchEvent(new Event('input',{ bubbles: true })); }
    let typed = startValue ?? '';
    for (const character of Array.from(value.slice(typed.length))) {
      await requireTarget(typed);
      const before = new InputEvent('beforeinput',{ bubbles: true,cancelable: true,inputType: 'insertText',data: character });
      if (!element.dispatchEvent(before)) throw inputError('student_input_cancelled');
      await requireTarget(typed,false);
      typed += character;
      setter.call(element,typed);
      element.dispatchEvent(new InputEvent('input',{ bubbles: true,inputType: 'insertText',data: character }));
      await requireTarget(typed);
      onCharacter(Array.from(typed).length);
      await new Promise(resolve => setTimeout(resolve,randomMs(100,280)));
    }
    await requireTarget(value);
    element.dispatchEvent(new Event('change',{ bubbles: true }));
  }
  async function trustedFormInput(element,action,value,keepFocus = false,startValue) {
    if (!fillSessionId || !element?.isConnected || !visible(element)) throw formError('student_trusted_input_unavailable',undefined,'Trusted form input is unavailable.');
    const token = crypto.randomUUID();
    const attribute = 'data-gla-trusted-target';
    const previous = element.getAttribute(attribute);
    const markers = new Map([[element,previous]]);
    const originalForm = element.form;
    const originalType = element.type;
    let rebindCount = 0;
    const originalFormAvailable = () => originalForm === null || originalForm.isConnected;
    const matchesOriginalForm = candidate => originalForm === null
      ? candidate.form === null
      : originalForm.isConnected && candidate.form === originalForm;
    const id = identity();
    const payload = { sessionId: fillSessionId,verificationId: id?.verificationId,programId: id?.programId,token,action,
      ...(action === 'fill' ? { value,mode: 'keyboard',delays: Array.from(value,() => 0),delayRange: [100,280],...(startValue !== undefined ? { startValue } : {}) } : {}) };
    if(startValue !== undefined && (action !== 'fill' || element.id !== 'sid-college-name' || typeof startValue !== 'string' || !startValue.length || !value.startsWith(startValue) || element.value !== startValue)) throw inputError('student_input_value_changed');
    const target = { element,action,sessionId: fillSessionId,focusChanged: false,transport: 'unknown',characterIndex: 0,startValue };
    const startedAt = Date.now();
    const sequence = ++inputSequence;
    const field = fieldsBySelector['#'+element.id]
      || (element.closest('#sid-college-name-menu') ? 'school' : element.closest('#sid-birthdate__month-menu') ? 'birth_month'
        : element.id === 'sid-submit-wrapper__collect-info' ? 'submit' : undefined);
    const trace = (event,extra = {}) => {
      try {
        // No element value/text, key, URL, token or raw exception enters telemetry.
        const rect = element.getBoundingClientRect();
        const hit = element.isConnected ? document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2) : null;
        const details = { event,field,action,transport: target.transport,inputSequence: sequence,elapsedMs: Date.now()-startedAt,
          targetState: { connected: element.isConnected,focused: document.activeElement === element,
            focusChanged: target.focusChanged,sessionMatches: target.sessionId === fillSessionId,
            markerMatches: element.getAttribute(attribute) === token,ariaDisabled: element.getAttribute('aria-disabled') === 'true',
            disabled: Boolean(element.disabled),readOnly: Boolean(element.readOnly),inert: Boolean(element.closest('[inert]')),
            rendered: Boolean(visible(element)),hitSelfOrDescendant: Boolean(hit && (hit === element || element.contains(hit))) },
          ...(Number.isInteger(extra.characterIndex) ? { characterIndex: extra.characterIndex } : {}),
          ...(inputReasons.includes(extra.inputReason) ? { inputReason: extra.inputReason } : {}) };
        console.info('[Student input]',JSON.stringify(details));
        // Telemetry never delays or retries input. The worker validates the live scope.
        void chrome.runtime.sendMessage({ namespace: 'operator.student.inputDiagnostic',details,
          payload: { sessionId: payload.sessionId,verificationId: payload.verificationId,programId: payload.programId,action } }).catch(() => {});
      } catch { /* A diagnostic channel failure cannot change form behavior. */ }
    };
    target.trace = trace;
    const validateReboundSchoolInput = candidate => {
      if (rebindCount && (candidate !== element || candidate !== target.element || !matchesOriginalForm(candidate)
        || candidate.type !== originalType || submitted || target.focusChanged
        || fillSessionId !== payload.sessionId || identity()?.verificationId !== id?.verificationId
        || identity()?.programId !== id?.programId || candidate.getAttribute(attribute) !== token)) throw inputError('student_input_target_changed');
    };
    const recoverSchoolInput = async (old,expected) => {
      if (action !== 'fill' || field !== 'school' || target.transport !== 'dom' || old.isConnected
        || rebindCount >= 2 || target.focusChanged || submitted || !originalFormAvailable()
        || fillSessionId !== payload.sessionId || identity()?.verificationId !== id?.verificationId
        || identity()?.programId !== id?.programId) throw inputError('student_input_target_changed');
      const authorized = await chrome.runtime.sendMessage({ namespace: 'operator.student.trustedFill',
        payload: { ...payload,value: undefined } }).catch(() => { throw inputError('student_input_channel_failed'); });
      if (authorized?.reason !== 'student_dom_transport' || authorized.inputDispatched !== false
        || authorized.fallbackAllowed !== true) throw inputError(authorized?.reason);
      if (old.isConnected) throw inputError('student_input_target_changed');
      const candidates = [...document.querySelectorAll('#sid-college-name')];
      const candidate = candidates.length === 1 ? candidates[0] : undefined;
      if (!(candidate instanceof HTMLInputElement) || !candidate.isConnected || !visible(candidate)
        || !matchesOriginalForm(candidate) || candidate.type !== originalType || candidate.disabled || candidate.readOnly
        || candidate.getAttribute('aria-disabled') === 'true' || candidate.closest('[inert]') || candidate.hasAttribute(attribute)
        || candidate.value !== (expected === null ? old.value : expected)
        || submitted || target.focusChanged || fillSessionId !== payload.sessionId
        || identity()?.verificationId !== id?.verificationId || identity()?.programId !== id?.programId) throw inputError('student_input_target_changed');
      const rect = candidate.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
      if (!hit || hit !== candidate && !candidate.contains(hit)) throw inputError('student_input_target_occluded');
      markers.set(candidate,candidate.getAttribute(attribute));
      element = candidate; target.element = candidate; rebindCount++;
      candidate.setAttribute(attribute,token);
      candidate.focus({ preventScroll: true });
      validateReboundSchoolInput(candidate);
      trace('rebound');
      return candidate;
    };
    const guard = event => {
      if (event.isTrusted && (event.target !== element || !element.isConnected)) {
        target.focusChanged = true; event.preventDefault(); event.stopImmediatePropagation();
      }
    };
    const types = ['keydown','keypress','beforeinput','keyup'];
    fillTargets.set(token,target); element.setAttribute(attribute,token);
    if (action === 'fill') types.forEach(type => document.addEventListener(type,guard,true));
    try {
      trace('start');
      element.scrollIntoView({ block: 'center',inline: 'center',behavior: 'instant' });
      trace('dispatch');
      let result = await chrome.runtime.sendMessage({ namespace: 'operator.student.trustedFill',payload });
      if (result?.reason === 'student_dom_transport' && result.transport === 'dom'
        && result.fallbackAllowed === true && result.inputDispatched === false) {
        target.transport = 'dom';
        trace('transport_ready');
        try {
          await compatibilityFormInput(element,action,value,async () => {
            const current = await chrome.runtime.sendMessage({ namespace: 'operator.student.trustedFill',checkTarget: true,payload: { ...payload,value: undefined } })
              .catch(() => { throw inputError('student_input_channel_failed'); });
            if (current?.reason !== 'student_dom_transport' || current.inputDispatched !== false || current.fallbackAllowed !== true) throw inputError(current?.reason);
          },characterIndex => trace('character',{ characterIndex }),recoverSchoolInput,validateReboundSchoolInput,startValue);
        } catch (error) {
          throw Object.assign(formError('student_trusted_input_failed',fieldsBySelector['#'+element.id],'Compatibility form input did not complete.'), {
            ...(inputReasons.includes(error.inputReason) ? { inputReason: error.inputReason } : {})
          });
        }
        result = { ok: true,transport: 'dom',trusted: false };
      }
      if (!result?.ok || target.focusChanged || action === 'fill' && (!element.isConnected || element.value !== value)) {
        const reason = target.focusChanged ? 'student_input_focus_changed' : result?.reason;
        throw Object.assign(formError('student_trusted_input_failed',fieldsBySelector['#'+element.id],'Trusted form input did not complete.'), {
          ...(inputReasons.includes(reason) ? { inputReason: reason } : {})
        });
      }
      if (action === 'fill') {
        // Blurring a combobox can remove its options before selection.
        if (!keepFocus) { element.blur(); element.focus({ preventScroll: true }); }
        trace('settle_start');
        // School search waits below can stop as soon as the exact option appears.
        if (!(field === 'school' && keepFocus)) await settleField();
        trace('settle_complete');
      }
      trace('complete');
      return element;
    } catch (error) {
      trace('failed',{ inputReason: error.inputReason });
      throw error;
    } finally {
      payload.value = ''; fillTargets.delete(token);
      if (action === 'fill') types.forEach(type => document.removeEventListener(type,guard,true));
      for (const [owned,original] of markers) if (owned.getAttribute(attribute) === token) {
        if (original === null) owned.removeAttribute(attribute); else owned.setAttribute(attribute,original);
      }
    }
  }
  const set = (selector,value,keepFocus = false) => trustedFormInput(one(selector),'fill',value,keepFocus);
  function inspectFillTarget(args) {
    const target = fillTargets.get(args?.token);
    const el = target?.element;
    const rejected = reason => { target?.trace('guard_rejected',{ inputReason: reason }); return { ok: false,reason }; };
    if (target && args.phase === 'prepare') { target.transport = 'browser'; target.trace('transport_ready'); }
    if (!target || args.sessionId !== fillSessionId || target.sessionId !== fillSessionId
      || args.action !== target.action || target.focusChanged || !visible(el) || !el.isConnected
      || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]')) return rejected('student_input_target_changed');
    const rect = el.getBoundingClientRect(); const x = rect.left+rect.width/2,y = rect.top+rect.height/2;
    const hit = document.elementFromPoint(x,y);
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !hit || hit !== el && !el.contains(hit)) {
      return rejected('student_input_target_occluded');
    }
    const coordinates = { x,y,viewportWidth: innerWidth,viewportHeight: innerHeight };
    if (args.action === 'fill') {
      if (!(el instanceof HTMLInputElement) || el.readOnly) return rejected('student_input_readonly');
      if (args.phase === 'prepare') {
        if(target.startValue !== undefined && (el.id !== 'sid-college-name' || el.value !== target.startValue)) return rejected('student_input_value_changed');
        el.focus({ preventScroll: true });
        if(target.startValue !== undefined)el.setSelectionRange(el.value.length,el.value.length);else el.select();
      }
      if (document.activeElement !== el) return rejected('student_input_focus_changed');
      if (args.expected !== null && el.value !== args.expected) return rejected('student_input_value_changed');
      if (target.transport === 'browser' && typeof args.expected === 'string') {
        const characterIndex = Array.from(args.expected).length;
        if (characterIndex > target.characterIndex) { target.characterIndex = characterIndex; target.trace('character',{ characterIndex }); }
      }
      return { ok: true,key: 'Enter',...coordinates };
    }
    if (!(el instanceof HTMLInputElement) && el.getAttribute('role') !== 'option'
      && !(el instanceof HTMLButtonElement && el.id === 'sid-submit-wrapper__collect-info')) return { ok: false,reason: 'student_input_click_rejected' };
    return { ok: true,...coordinates };
  }
  const wait = async (check,deadline = Date.now() + 12000,code = 'student_form_condition_timeout',field) => { while (Date.now() < deadline) { checkRateLimit(identity()?.verificationId); const result = await check(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 100)); } checkRateLimit(identity()?.verificationId); throw formError(code,field,'Form condition timed out.'); };
  const readyInput = (selector,deadline = Date.now() + 12000) => wait(() => {
    const list = [...document.querySelectorAll(selector)].filter(visible);
    if (list.length > 1) throw formError('student_control_ambiguous',fieldsBySelector[selector],'Form control is ambiguous.');
    const el = list[0];
    return el instanceof HTMLInputElement && !el.disabled && el.getAttribute('aria-disabled') !== 'true' ? el : undefined;
  },Math.min(deadline,Date.now() + 12000),'student_control_missing',fieldsBySelector[selector]);
  const selectedSchool = expected => {
    const chips = [...document.querySelectorAll('.sid-college-name-id .sid-selected-org__name')].filter(visible);
    if (chips.length > 1) throw new Error('Selected school is ambiguous.');
    if (!chips.length) return false;
    const name = chips[0].cloneNode(true);
    name.querySelectorAll('.sid-selected-org__location').forEach(el => el.remove());
    if (normalize(name.textContent) !== normalize(expected)) throw new Error('Selected school differs from the requested school.');
    return true;
  };
  const matchingOption = (label, menuId, school = false) => {
      const menu = document.getElementById(menuId);
      if (!visible(menu)) return;
      const matches = [...menu.querySelectorAll('[role="option"]')].filter(el => {
        if (!visible(el)) return false;
        const names = school ? [...el.querySelectorAll('.sid-organization-list__name')] : [];
        return names.length ? names.length === 1 && normalize(names[0].textContent) === normalize(label) : normalize(el.textContent) === normalize(label);
      });
      if (matches.length > 1) throw new Error('Ambiguous official option.');
      if (matches[0] && (matches[0].disabled || matches[0].hasAttribute('disabled') || matches[0].getAttribute('aria-disabled') === 'true')) throw new Error('Official option is disabled.');
      return matches[0];
  };
  const chooseOption = async el => {
    await trustedFormInput(el,'click');
    await settleField();
  };
  const option = async (label, menuId, school = false,deadline = Date.now() + 12000) => {
    const el = await wait(() => matchingOption(label,menuId,school),Math.min(deadline,Date.now() + 12000),school ? 'student_school_option_unavailable' : 'student_month_option_unavailable',school ? 'school' : 'birth_month');
    await chooseOption(el);
  };
  const searchSchool = async label => {
    const words = [...label.matchAll(/\S+/g)];
    let prefix;
    for(let index=0;index<words.length;index++) {
      const existing=matchingOption(label,'sid-college-name-menu',true);
      if(existing){await chooseOption(existing);return;}
      const next=index===words.length-1?label:label.slice(0,words[index].index+words[index][0].length);
      await readyInput('#sid-college-name');
      await trustedFormInput(one('#sid-college-name'),'fill',next,true,prefix);
      prefix=next;
      const deadline=Date.now()+(index===words.length-1?12000:randomMs(1000,3000));
      // Poll the observed menu during the normal settling interval. A match
      // returns immediately; only an absent exact name advances to another word.
      while(true){
        checkRateLimit(identity()?.verificationId);
        const found=matchingOption(label,'sid-college-name-menu',true);
        if(found){await chooseOption(found);return;}
        if(Date.now()>=deadline)break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
    }
    throw formError('student_school_option_unavailable','school','Exact school option did not appear.');
  };
  const rejected = () => [...document.querySelectorAll('h1,[role="heading"]')].some(el => visible(el) && normalize(el.textContent) === "We couldn't continue your verification");
  const verificationLimitVisible = () => [...document.querySelectorAll('h1,[role="heading"]')].some(el => visible(el) && normalize(el.textContent) === 'Verification Limit Exceeded');
  const terminalErrors = expectedId => latest && latest.verificationId === expectedId && latest.errorIds.some(code => ['fraudRulesReject','docReviewLimitExceeded'].includes(code));
  const checkRateLimit = expectedId => {
    if (terminalErrors(expectedId)) throw new Error('Verification was rejected or reached its document review limit.');
    if (verificationLimitVisible() || latest?.step === 'rateLimit' && latest.verificationId === expectedId) throw formError('student_verification_rate_limited',undefined,'Official page reached the verification limit.');
  };
  const emailLoopVisible = () => visible(document.querySelector('#sid-resend-email')) && [...document.querySelectorAll('h1,[role="heading"]')].filter(el => visible(el) && normalize(el.textContent) === 'Check your email').length === 1;
  const documentUploadVisible = () => {
    const section = document.querySelector('#sid-step-doc-upload');
    return visible(section) && [...document.querySelectorAll('h1,[role="heading"]')].some(el => visible(el) && normalize(el.textContent) === 'Upload documents that confirm your student status');
  };
  const documentRetryAllowed = () => documentSubmitted && documentReviewObserved && responseSequence > documentSubmissionSequence && latest?.verificationId === identity()?.verificationId && latest?.step === 'docUpload' && !latest.errorIds.length;
  const documentUploadReady = () => documentUploadVisible() && (!documentSubmitted || documentRetryAllowed());
  const status = expectedId => {
    // This is passive evidence from the official page, not independent server attestation.
    // It cannot establish a ChatGPT entitlement; offerGranted remains false.
    if (terminalErrors(expectedId)) return { step: 'error', errorIds: latest.errorIds, verified: false, offerGranted: false };
    if (verificationLimitVisible()) return { step: 'rateLimit', errorIds: [], verified: false, offerGranted: false };
    if (latest?.verificationId === expectedId && ['rateLimit','httpError','transportError'].includes(latest.step)) return { step: latest.step, errorIds: [], verified: false, offerGranted: false };
    if (rejected()) return { step: 'error', errorIds: latest?.verificationId === expectedId && latest.errorIds.length ? latest.errorIds : ['unclassified_ui_error'], verified: false, offerGranted: false, restartEligible: true };
    if (latest?.verificationId === expectedId && latest.errorIds.length) return { step: 'error', errorIds: latest.errorIds, verified: false, offerGranted: false };
    // Observed official email UI also survives a missed MAIN-world response event.
    // Identity was checked by the caller; this never clicks Resend email or proves success.
    if (emailLoopVisible()) return { step: 'emailLoop', errorIds: [], verified: false, offerGranted: false };
    if (documentUploadReady()) return { step: 'docUpload', errorIds: [], verified: false, offerGranted: false, documentRetryAllowed: documentRetryAllowed() };
    if (documentSubmitted && latest?.verificationId === expectedId && latest.step === 'docUpload') return { step: 'pending', errorIds: [], verified: false, offerGranted: false };
    if (latest?.verificationId === expectedId && !(submitted && latest.step === 'collectStudentPersonalInfo')) return { step: latest.step, errorIds: latest.errorIds, verified: latest.step === 'success' && !latest.errorIds.length, offerGranted: false };
    return { step: !submitted && visible(document.querySelector('#sid-first-name')) ? 'collectStudentPersonalInfo' : 'pending', errorIds: [], verified: false, offerGranted: false };
  };
  const execute = async message => {
    if (message.operation === 'formFrameGuard') {
      // Parent-document hit testing keeps overlays out without debugger/OOPIF
      // DOM commands. Nested or transformed ambiguous frames fail closed.
      if (location.origin !== 'https://chatgpt.com') throw new Error('Unsupported form parent.');
      const args = message.args || {};
      const frames = [...document.querySelectorAll('iframe')].filter(frame => frame.src === args.frameUrl && visible(frame));
      if (frames.length !== 1) return { ok: false };
      const frame = frames[0]; const rect = frame.getBoundingClientRect();
      const transform = getComputedStyle(frame).transform;
      if (transform !== 'none') {
        if (!/^matrix\(/.test(transform)) return { ok: false };
        const matrix = new DOMMatrixReadOnly(transform);
        if (matrix.a <= 0 || matrix.d <= 0 || matrix.b !== 0 || matrix.c !== 0) return { ok: false };
      }
      if (!(args.viewportWidth > 0 && args.viewportHeight > 0 && frame.offsetWidth > 0 && frame.offsetHeight > 0)) return { ok: false };
      const x = rect.left+(frame.clientLeft+args.x*frame.clientWidth/args.viewportWidth)*rect.width/frame.offsetWidth;
      const y = rect.top+(frame.clientTop+args.y*frame.clientHeight/args.viewportHeight)*rect.height/frame.offsetHeight;
      return { ok: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && document.elementFromPoint(x,y) === frame && !frame.closest('[inert]') };
    }
    if (message.operation === 'entryGateStatus') {
      if (location.origin !== 'https://chatgpt.com' || !location.pathname.startsWith('/students/')) throw new Error('Wrong official student claim tab.');
      const unavailable = [...document.querySelectorAll('[role="alert"]')].some(el => visible(el) && normalize(el.textContent) === "We couldn't open student verification right now. Please try again.");
      if (unavailable) throw formError('student_entry_service_unavailable',undefined,'Official student verification could not open.');
      return { waiting: true };
    }
    if (message.operation === 'entryRetry') {
      if (location.origin !== 'https://chatgpt.com' || !location.pathname.startsWith('/students/')) throw new Error('Wrong official student claim tab.');
      // Navigation can complete between tabs.get() and delivery to the new document.
      if (location.pathname !== '/students/claim') return { waiting: true };
      if (retryAttempted) return { gateClicked: true };
      if (!message.allowEntryRetry || submitted) return { waiting: true };
      const heading = [...document.querySelectorAll('h1,h2,h3,[role="heading"]')].some(el => visible(el) && normalize(el.textContent) === "We couldn't verify your eligibility");
      if (!heading) return { waiting: true };
      const buttons = [...document.querySelectorAll('button')].filter(el => visible(el) && normalize(el.textContent) === 'Try again');
      if (!buttons.length) return { waiting: true };
      if (buttons.length !== 1) throw new Error('Student claim retry is ambiguous.');
      const button = buttons[0];
      if (!(button instanceof HTMLButtonElement) || button.getAttribute('type') !== 'button') throw new Error('Unsupported student claim retry control.');
      if (button.disabled || button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true') throw new Error('Student claim retry is disabled.');
      retryAttempted = true; button.click(); return { gateClicked: true };
    }
    if (message.operation === 'entry') {
      if (location.origin !== 'https://chatgpt.com' || !location.pathname.startsWith('/students/')) throw new Error('Wrong official student entry tab.');
      if (entryAttempted) return { clicked: true };
      const observed = [...document.querySelectorAll('button,a')].filter(el => visible(el) && /^Claim free offer$/i.test(el.textContent.trim()));
      if (observed.length) {
        const destinations = observed.map(el => {
          if (el.tagName !== 'A') throw new Error('Unsupported student claim control.');
          const url = new URL(el.getAttribute('href') || '',location.href);
          const target = el.getAttribute('target') || '';
          if (url.origin !== 'https://chatgpt.com' || url.pathname !== '/students/claim' || url.username || url.password || url.hash || !['','_self'].includes(target) || url.searchParams.getAll('campaign').length !== 1 || url.searchParams.get('campaign') !== 'students_2026' || url.searchParams.getAll('students_entry_id').length !== 1 || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(url.searchParams.get('students_entry_id') || '')) throw new Error('Student claim destination is not a valid official target.');
          if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled')) throw new Error('Student entry is disabled.');
          return url.href;
        });
        if (new Set(destinations).size !== 1) throw new Error('Student claim destinations are ambiguous.');
        // Observed repeated anchors lead to exactly the same official entity.
        entryAttempted = true; observed[0].click(); return { clicked: true };
      }
      const candidates = [...document.querySelectorAll('button,a')].filter(el => visible(el) && /^(Claim offer|Claim now|Get started|Verify student status)$/i.test(el.textContent.trim()));
      if (candidates.length !== 1) return { waiting: true };
      if (candidates[0].disabled || candidates[0].getAttribute('aria-disabled') === 'true') throw new Error('Student entry is disabled.');
      entryAttempted = true; candidates[0].click(); return { clicked: true };
    }
    if (!origins.includes(location.origin)) throw new Error('Wrong verification origin.');
    const id = identity();
    if (message.verificationId && id && id.verificationId !== message.verificationId) throw new Error('Verification frame identity changed.');
    if (message.operation === 'probe') {
      checkRateLimit(id?.verificationId);
      if (rejected() || latest?.verificationId === id?.verificationId && latest?.step === 'error') throw new Error('Verification is rejected. Use official support; automatic restart is disabled.');
      if (visible(document.querySelector('#sid-first-name'))) return { ready: true, ...id };
      const buttons = [...document.querySelectorAll('button')].filter(el => visible(el) && el.textContent.trim() === 'Try again');
      if (retryAttempted) return { gateClicked: true };
      if (message.allowEntryRetry && !submitted && buttons.length === 1 && !buttons[0].disabled && !buttons[0].hasAttribute('disabled') && buttons[0].getAttribute('aria-disabled') !== 'true') { retryAttempted = true; buttons[0].click(); return { gateClicked: true }; }
      return { waiting: true };
    }
    const expectedId = message.verificationId;
    if (!/^[a-f0-9]{24}$/i.test(expectedId || '')) throw new Error('Missing verification identity.');
    if (message.operation === 'status') {
      if (!id || id.verificationId !== expectedId || message.programId && id.programId !== message.programId) throw new Error('Verification status identity changed.');
      return status(expectedId);
    }
    checkRateLimit(expectedId);
    if (!id || id.verificationId !== expectedId || message.programId && id.programId !== message.programId || rejected() || latest?.verificationId === expectedId && latest.step === 'error') throw new Error('Verification is not writable.');
    if (message.operation === 'trustedFillInspect') return inspectFillTarget(message.args);
    if (message.operation === 'documentChunk') {
      if (!documentUploadReady()) throw new Error('Document upload is unavailable or review has not returned an upload retry.');
      const { requestId, fileIndex, fileCount, chunkIndex, chunkCount, data } = message.args || {};
      if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId) || fileCount !== 1 || fileIndex !== 0 || !Number.isInteger(chunkIndex) || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 128 || chunkIndex < 0 || chunkIndex >= chunkCount || typeof data !== 'string' || !data.length || data.length > 300000) throw new Error('Invalid PDF chunk.');
      if (documentRequests.has(requestId) || documentRequests.size >= 3) throw new Error('Document request was already submitted or the three-upload limit was reached.');
      if (documentSubmitted) { documentSubmitted = false; documentChunks = undefined; }
      if (!documentChunks) documentChunks = { requestId, files: new Map() };
      if (documentChunks.requestId !== requestId) throw new Error('PDF chunks conflict.');
      if (!documentChunks.files.has(fileIndex)) documentChunks.files.set(fileIndex,{ chunkCount, parts: new Map(), encodedSize: 0 });
      const file = documentChunks.files.get(fileIndex);
      if (file.chunkCount !== chunkCount || file.parts.has(chunkIndex) || file.encodedSize + data.length > 24 * 1024 * 1024) throw new Error('PDF chunks conflict.');
      file.parts.set(chunkIndex, data); file.encodedSize += data.length;
      return { completed: true };
    }
    if (message.operation === 'documentCommit') {
      if (documentSubmitted || !documentUploadVisible()) throw new Error('Document upload is unavailable or was already attempted.');
      const { requestId, files } = message.args || {};
      if (!documentChunks || documentChunks.requestId !== requestId || !Array.isArray(files) || files.length !== 1 || documentChunks.files.size !== 1) throw new Error('Exactly one transcript PDF is required.');
      const transfer = new DataTransfer();
      for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
        const { filename, chunkCount, byteCount } = files[fileIndex] || {};
        const fileChunks = documentChunks.files.get(fileIndex);
        if (!fileChunks || fileChunks.chunkCount !== chunkCount || fileChunks.parts.size !== chunkCount ||
          !Number.isInteger(byteCount) || byteCount < 6 || byteCount > 16 * 1024 * 1024 || typeof filename !== 'string' || !/^[^\\/:*?"<>|\r\n]{1,120}\.pdf$/i.test(filename)) throw new Error('PDF is incomplete.');
        const parts = [];
        let size = 0;
        for (let index = 0; index < chunkCount; index++) {
          const encoded = fileChunks.parts.get(index);
          if (typeof encoded !== 'string') throw new Error('PDF chunk is missing.');
          const binary = atob(encoded);
          const bytes = new Uint8Array(binary.length);
          for (let offset = 0; offset < binary.length; offset++) bytes[offset] = binary.charCodeAt(offset);
          parts.push(bytes); size += bytes.length;
          if (size > byteCount) throw new Error('PDF exceeds the declared size.');
        }
        if (size !== byteCount) throw new Error('PDF size differs from the bridge response.');
        const pdf = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { pdf.set(part, offset); offset += part.length; }
        if (String.fromCharCode(...pdf.subarray(0, 5)) !== '%PDF-') throw new Error('Document is not a PDF.');
        transfer.items.add(new File([pdf], filename, { type: 'application/pdf' }));
      }
      const inputs = [...document.querySelectorAll('#sid-step-doc-upload input[type="file"]')];
      if (inputs.length !== 1 || !(inputs[0] instanceof HTMLInputElement) || inputs[0].disabled || inputs[0].getAttribute('aria-disabled') === 'true' || !inputs[0].accept.split(',').map(value => value.trim().toLowerCase()).some(value => value === '.pdf' || value === 'application/pdf') || !inputs[0].multiple) throw new Error('Official PDF input is unavailable or ambiguous.');
      const selectedFiles = () => [...document.querySelectorAll('#sid-step-doc-upload .sid-file-list__name')].filter(visible);
      if (inputs[0].files?.length || selectedFiles().length) throw new Error('Document input already contains a file.');
      inputs[0].files = transfer.files;
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[0].dispatchEvent(new Event('change', { bubbles: true }));
      // The official form clears/replaces the native input after React accepts a file.
      // Read the rendered file list and the new Submit control instead of the cleared input.
      const button = await wait(() => {
        const files = selectedFiles();
        const names = files.map(file => file.textContent);
        const expected = message.args.files.map(file => file.filename);
        if (names.length > expected.length || new Set(names).size !== names.length || names.some(name => !expected.includes(name))) throw new Error('Selected documents differ from the bridge response.');
        if (names.length !== expected.length) return;
        const buttons = [...document.querySelectorAll('#sid-step-doc-upload button.sid-doc-upload-submit-btn')].filter(el => visible(el) && normalize(el.textContent) === 'Submit');
        if (buttons.length > 1) throw new Error('Document submit button is ambiguous.');
        return buttons.length === 1 && buttons[0] instanceof HTMLButtonElement && !buttons[0].disabled && buttons[0].getAttribute('aria-disabled') !== 'true' ? buttons[0] : undefined;
      });
      documentChunks = undefined;
      if (!documentUploadVisible() || identity()?.verificationId !== expectedId) throw new Error('Verification changed before document submission.');
      documentSubmitted = true;
      documentRequests.add(requestId);
      documentSubmissionSequence = responseSequence; documentReviewObserved = false;
      button.click();
      return { completed: true };
    }
    if (message.operation === 'fill') {
      const r = message.args?.record;
      if (!r || ![r.schoolName,r.firstName,r.lastName,r.email].every(x => typeof x === 'string' && x.trim()) || ![r.birthMonth,r.birthDay,r.birthYear].every(Number.isInteger)) throw new Error('Invalid student field record.');
      const date = new Date(Date.UTC(r.birthYear,r.birthMonth - 1,r.birthDay));
      if (date.getUTCFullYear() !== r.birthYear || date.getUTCMonth() !== r.birthMonth - 1 || date.getUTCDate() !== r.birthDay || date.getTime() > Date.now()) throw new Error('Invalid birth date.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) throw new Error('Invalid email.');
      if (fillSessionId || !/^[a-f0-9-]{36}$/i.test(message.fillSessionId || '')) throw formError('student_trusted_input_unavailable',undefined,'Missing or concurrent trusted form input session.');
      fillSessionId = message.fillSessionId;
      try {
      if (!selectedSchool(r.schoolName)) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await readyInput('#sid-college-name');
          // A new search is safe before any form submission; select only a real official option.
          try { await searchSchool(r.schoolName); break; }
          catch (error) { if (error.code !== 'student_school_option_unavailable' || attempt === 2) throw error; }
        }
        await wait(() => selectedSchool(r.schoolName),Date.now() + 12000,'student_school_option_unavailable','school');
      }
      const month = ['January','February','March','April','May','June','July','August','September','October','November','December'][r.birthMonth - 1];
      const monthInput = await readyInput('#sid-birthdate__month');
      await trustedFormInput(monthInput,'click');
      await settleField();
      await set('#sid-birthdate__month',month,true); await option(month,'sid-birthdate__month-menu',false);
      let monthStableSince;
      await wait(() => {
        const input = document.querySelector('#sid-birthdate__month');
        if (!visible(input) || input.value !== month) { monthStableSince = undefined; return false; }
        if (monthStableSince === undefined) monthStableSince = Date.now();
        return Date.now() - monthStableSince >= 100;
      },Date.now() + 12000,'student_field_readback_timeout','birth_month');
      const fields = [['#sid-first-name',r.firstName],['#sid-last-name',r.lastName],['#sid-birthdate-day',String(r.birthDay)],['#sid-birthdate-year',String(r.birthYear)],['#sid-email',r.email]];
      for (const [selector,value] of fields) {
        await readyInput(selector);
        await set(selector,value);
        let stableSince, resets = 0;
        await wait(async () => {
          const list = [...document.querySelectorAll(selector)].filter(visible);
          if (list.length > 1) throw formError('student_control_ambiguous',fieldsBySelector[selector],'Form control is ambiguous.');
          if (!list.length || list[0].disabled) { stableSince = undefined; return false; }
          if (list[0].value !== value) {
            stableSince = undefined;
            if (identity()?.verificationId !== expectedId || submitted || resets >= 2) throw formError('student_field_readback_timeout',fieldsBySelector[selector],'Field readback differs after rendering.');
            resets++; await set(selector,value); return false;
          }
          if (stableSince === undefined) stableSince = Date.now();
          return Date.now() - stableSince >= 100;
        },Date.now() + 12000,'student_field_readback_timeout',fieldsBySelector[selector]);
      }
      await wait(() => selectedSchool(r.schoolName) && [...fields,['#sid-birthdate__month',month]].every(([selector,value]) => one(selector).value === value),Date.now() + 12000,'student_field_readback_timeout');
      return { completed: true };
      } finally { fillSessionId = undefined; }
    }
    if (message.operation === 'submit') {
      const el = one('#sid-submit-wrapper__collect-info'); if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error('Form is incomplete.');
      if (fillSessionId || !/^[a-f0-9-]{36}$/i.test(message.fillSessionId || '')) throw formError('student_trusted_input_unavailable',undefined,'Missing or concurrent trusted form input session.');
      fillSessionId = message.fillSessionId;
      try { submitted = true; await trustedFormInput(el,'click'); return { completed: true }; }
      finally { fillSessionId = undefined; }
    }
    throw new Error('Unsupported student operation.');
  };
  chrome.runtime.onMessage.addListener((message,sender,respond) => {
    if (sender.id !== chrome.runtime.id || message?.namespace !== 'operator.student') return;
    execute(message).then(result => respond({ ok: true, result }), error => respond({ ok: false, error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.field ? { field: error.field } : {}), ...(inputReasons.includes(error.inputReason) ? { inputReason: error.inputReason } : {}) })); return true;
  });
})();
