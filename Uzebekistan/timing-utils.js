(function initStripeAutofillTiming(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.StripeAutofillTiming = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createStripeAutofillTiming(root) {
  function loadTimingConfig() {
    if (root?.StripeAutofillTimingConfig) {
      return root.StripeAutofillTimingConfig;
    }
    if (typeof require === 'function') {
      return require('./timing-config.js');
    }
    return null;
  }

  const timingConfig = loadTimingConfig();
  if (!timingConfig?.DEFAULT_FIELD_TIMING || !timingConfig?.EXACT_FIELD_TIMINGS) {
    throw new Error('timing-config.js is required before timing-utils.js');
  }

  const defaultTiming = timingConfig.DEFAULT_FIELD_TIMING;
  const fieldTiming = timingConfig.EXACT_FIELD_TIMINGS;

  function toDelay(value, fallback = 0) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return Math.max(0, Number.parseInt(fallback, 10) || 0);
    return Math.max(0, parsed);
  }

  function hasOwnValue(object, key) {
    return object && Object.prototype.hasOwnProperty.call(object, key);
  }

  function toStrictDelay(value, label) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
      throw new Error(`${label} must be a finite number.`);
    }
    if (parsed < 0) {
      throw new Error(`${label} must not be negative.`);
    }
    return parsed;
  }

  function resolveDelayValue(timing, fallback, key) {
    const value = hasOwnValue(timing, key) ? timing[key] : fallback?.[key];
    return toStrictDelay(value, key);
  }

  function validateDelayRange(min, max, minLabel, maxLabel) {
    if (min > max) {
      throw new Error(`${minLabel} must be less than or equal to ${maxLabel}.`);
    }
  }

  function resolveGroupPauseDelay(timing, fallback, key) {
    const value = hasOwnValue(timing, key) ? timing[key] : fallback?.[key];
    if (value === undefined) {
      throw new Error(`${key} is required when groupPauseEvery is configured.`);
    }
    return toStrictDelay(value, key);
  }

  function resolveGroupPauseEvery(timing, fallback) {
    const value = hasOwnValue(timing, 'groupPauseEvery') ? timing.groupPauseEvery : fallback?.groupPauseEvery;
    if (value === undefined) {
      throw new Error('groupPauseEvery is required when group pause delays are configured.');
    }
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
      throw new Error('groupPauseEvery must be a finite number.');
    }
    if (parsed <= 0) {
      throw new Error('groupPauseEvery must be greater than 0.');
    }
    return parsed;
  }

  function hasAnyOwnValue(object, keys) {
    return keys.some((key) => hasOwnValue(object, key));
  }

  function resolveOptionalDelayRange(timing, fallback, minKey, maxKey, label) {
    const hasRange = hasAnyOwnValue(timing, [minKey, maxKey])
      || hasAnyOwnValue(fallback, [minKey, maxKey]);
    if (!hasRange) return null;

    const min = resolveDelayValue(timing, fallback, minKey);
    const max = resolveDelayValue(timing, fallback, maxKey);
    validateDelayRange(min, max, minKey, maxKey);

    return {
      min,
      max,
      label
    };
  }

  function resolveCharacterPauseCharacters(timing, fallback) {
    const value = hasOwnValue(timing, 'characterPauseCharacters')
      ? timing.characterPauseCharacters
      : fallback?.characterPauseCharacters;

    if (value === undefined) {
      throw new Error('characterPauseCharacters is required when character pauses are configured.');
    }
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error('characterPauseCharacters must be a non-empty array.');
    }

    const normalized = value.map((entry) => String(entry));
    if (normalized.some((entry) => entry.length === 0)) {
      throw new Error('characterPauseCharacters entries must not be empty.');
    }

    return Array.from(new Set(normalized));
  }

  function resolveCharacterPauseChance(timing, fallback) {
    const value = hasOwnValue(timing, 'characterPauseChance')
      ? timing.characterPauseChance
      : fallback?.characterPauseChance;
    if (value === undefined) return 1;

    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      throw new Error('characterPauseChance must be a finite number.');
    }
    if (parsed < 0 || parsed > 1) {
      throw new Error('characterPauseChance must be between 0 and 1.');
    }

    return parsed;
  }

  function normalizeTiming(timing = {}, fallback = defaultTiming) {
    const safeFallback = fallback || defaultTiming;
    const typingMinMs = resolveDelayValue(timing, safeFallback, 'typingMinMs');
    const typingMaxMs = resolveDelayValue(timing, safeFallback, 'typingMaxMs');
    validateDelayRange(typingMinMs, typingMaxMs, 'typingMinMs', 'typingMaxMs');

    const transitionMinMs = resolveDelayValue(timing, safeFallback, 'transitionMinMs');
    const transitionMaxMs = resolveDelayValue(timing, safeFallback, 'transitionMaxMs');
    validateDelayRange(transitionMinMs, transitionMaxMs, 'transitionMinMs', 'transitionMaxMs');

    const normalized = {
      typingMinMs,
      typingMaxMs,
      transitionMinMs,
      transitionMaxMs
    };

    const hasGroupPause = hasOwnValue(timing, 'groupPauseEvery')
      || hasOwnValue(timing, 'groupPauseMinMs')
      || hasOwnValue(timing, 'groupPauseMaxMs')
      || hasOwnValue(safeFallback, 'groupPauseEvery')
      || hasOwnValue(safeFallback, 'groupPauseMinMs')
      || hasOwnValue(safeFallback, 'groupPauseMaxMs');

    if (hasGroupPause) {
      const groupPauseEvery = resolveGroupPauseEvery(timing, safeFallback);
      const groupPauseMinMs = resolveGroupPauseDelay(timing, safeFallback, 'groupPauseMinMs');
      const groupPauseMaxMs = resolveGroupPauseDelay(timing, safeFallback, 'groupPauseMaxMs');
      validateDelayRange(groupPauseMinMs, groupPauseMaxMs, 'groupPauseMinMs', 'groupPauseMaxMs');

      normalized.groupPauseEvery = groupPauseEvery;
      normalized.groupPauseMinMs = groupPauseMinMs;
      normalized.groupPauseMaxMs = groupPauseMaxMs;
    }

    const initialPause = resolveOptionalDelayRange(
      timing,
      safeFallback,
      'initialPauseMinMs',
      'initialPauseMaxMs',
      'initialPause'
    );
    if (initialPause) {
      normalized.initialPauseMinMs = initialPause.min;
      normalized.initialPauseMaxMs = initialPause.max;
    }

    const hasCharacterPause = hasAnyOwnValue(timing, [
      'characterPauseCharacters',
      'characterPauseMinMs',
      'characterPauseMaxMs',
      'characterPauseChance'
    ]) || hasAnyOwnValue(safeFallback, [
      'characterPauseCharacters',
      'characterPauseMinMs',
      'characterPauseMaxMs',
      'characterPauseChance'
    ]);

    if (hasCharacterPause) {
      const characterPause = resolveOptionalDelayRange(
        timing,
        safeFallback,
        'characterPauseMinMs',
        'characterPauseMaxMs',
        'characterPause'
      );
      if (!characterPause) {
        throw new Error('characterPauseMinMs and characterPauseMaxMs are required when character pauses are configured.');
      }

      normalized.characterPauseCharacters = resolveCharacterPauseCharacters(timing, safeFallback);
      normalized.characterPauseMinMs = characterPause.min;
      normalized.characterPauseMaxMs = characterPause.max;
      normalized.characterPauseChance = resolveCharacterPauseChance(timing, safeFallback);
    }

    return normalized;
  }

  function resolveFieldTiming(fieldKey, config = {}) {
    const baseTiming = fieldTiming[fieldKey] || defaultTiming;
    const fieldOverrides = config?.fieldTiming?.[fieldKey] || config?.timing?.[fieldKey] || null;
    const normalized = normalizeTiming(fieldOverrides ? { ...baseTiming, ...fieldOverrides } : baseTiming, defaultTiming);
    const multiplier = Number(config?.typingSpeedMultiplier);
    if (!Number.isFinite(multiplier) || multiplier <= 1) return normalized;
    const accelerated = { ...normalized };
    for (const key of [
      'typingMinMs', 'typingMaxMs', 'transitionMinMs', 'transitionMaxMs',
      'groupPauseMinMs', 'groupPauseMaxMs', 'initialPauseMinMs', 'initialPauseMaxMs',
      'characterPauseMinMs', 'characterPauseMaxMs'
    ]) {
      if (Number.isFinite(accelerated[key])) accelerated[key] = Math.max(0, Math.round(accelerated[key] / multiplier));
    }
    return accelerated;
  }

  function getFieldTiming(fieldKey, config = {}) {
    return resolveFieldTiming(fieldKey, config);
  }

  function isNodeTestEnv() {
    return typeof process === 'object'
      && process?.env?.NODE_ENV === 'test';
  }

  function randomBetween(min, max, options = {}) {
    const low = toStrictDelay(min, 'min');
    const high = toStrictDelay(max, 'max');
    if (low > high) {
      throw new Error('min must be less than or equal to max.');
    }
    if (high <= low) return low;

    if (isNodeTestEnv() || options.deterministic) {
      if (options.deterministicDelayMs !== undefined) {
        return Math.min(high, Math.max(low, toDelay(options.deterministicDelayMs, low)));
      }
      return Math.floor((low + high) / 2);
    }

    const rng = typeof options.random === 'function' ? options.random : Math.random;
    return Math.floor(rng() * (high - low + 1)) + low;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getDelayOptions(config = {}) {
    return {
      deterministic: Boolean(config.deterministicTiming || config.deterministicDelay),
      deterministicDelayMs: config.deterministicDelayMs
    };
  }

  function shouldGroupPause(timing, index, length) {
    const every = toDelay(timing?.groupPauseEvery, 0);
    return every > 0
      && index > 0
      && (index + 1) % every === 0
      && index !== length - 1;
  }

  function usesDeterministicPauses(options = {}) {
    return Boolean(isNodeTestEnv() || options.deterministic);
  }

  function shouldApplyChance(chance, options = {}) {
    if (chance <= 0) return false;
    if (chance >= 1) return true;
    if (usesDeterministicPauses(options)) return true;

    const rng = typeof options.random === 'function' ? options.random : Math.random;
    return rng() < chance;
  }

  function shouldCharacterPause(timing, char, options = {}) {
    if (!Array.isArray(timing?.characterPauseCharacters) || timing.characterPauseCharacters.length === 0) {
      return false;
    }

    if (!timing.characterPauseCharacters.includes(char)) {
      return false;
    }

    return shouldApplyChance(Number(timing.characterPauseChance ?? 1), options);
  }

  function buildDelayPlan(value, timing, options = {}) {
    const text = String(value ?? '');
    const safeTiming = normalizeTiming(timing, defaultTiming);
    const plan = [];

    if (text.length > 0 && safeTiming.initialPauseMinMs !== undefined) {
      plan.push({
        type: 'initialPause',
        index: -1,
        ms: randomBetween(safeTiming.initialPauseMinMs, safeTiming.initialPauseMaxMs, options)
      });
    }

    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      plan.push({
        type: 'typing',
        index: i,
        ms: randomBetween(safeTiming.typingMinMs, safeTiming.typingMaxMs, options)
      });

      if (shouldGroupPause(safeTiming, i, text.length)) {
        plan.push({
          type: 'groupPause',
          index: i,
          ms: randomBetween(safeTiming.groupPauseMinMs, safeTiming.groupPauseMaxMs, options)
        });
      }

      if (shouldCharacterPause(safeTiming, char, options)) {
        plan.push({
          type: 'characterPause',
          index: i,
          ms: randomBetween(safeTiming.characterPauseMinMs, safeTiming.characterPauseMaxMs, options),
          char
        });
      }
    }

    plan.push({
      type: 'transition',
      index: text.length,
      ms: randomBetween(safeTiming.transitionMinMs, safeTiming.transitionMaxMs, options)
    });

    return plan;
  }

  async function typeIntoField(input, value, timing, options = {}) {
    if (!input || input.disabled || input.readOnly) return false;

    const text = String(value ?? '');
    const safeTiming = normalizeTiming(timing, defaultTiming);
    const sleepFn = typeof options.sleep === 'function' ? options.sleep : sleep;
    const delayOptions = options.delayOptions || getDelayOptions(options.config || {});
    const getValue = typeof options.getValue === 'function'
      ? options.getValue
      : (el) => String(el.value || '');
    const setValue = typeof options.setValue === 'function'
      ? options.setValue
      : (el, nextValue) => { el.value = nextValue; };
    const dispatchKeyboardEvent = typeof options.dispatchKeyboardEvent === 'function'
      ? options.dispatchKeyboardEvent
      : () => {};
    const dispatchInputEvent = typeof options.dispatchInputEvent === 'function'
      ? options.dispatchInputEvent
      : (el, data) => {
        if (typeof Event === 'function' && typeof el.dispatchEvent === 'function') {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      };
    const dispatchChangeEvent = typeof options.dispatchChangeEvent === 'function'
      ? options.dispatchChangeEvent
      : (el) => {
        if (typeof Event === 'function' && typeof el.dispatchEvent === 'function') {
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      };

    if (options.focus !== false && typeof input.focus === 'function') {
      input.focus();
    }

    if (options.clearBeforeTyping !== false) {
      setValue(input, '');
    }

    if (options.wholeValue === true) {
      setValue(input, text);
      dispatchInputEvent(input, text);
      dispatchChangeEvent(input);
      await sleepFn(randomBetween(safeTiming.transitionMinMs, safeTiming.transitionMaxMs, delayOptions));
      return getValue(input) === text;
    }

    if (text.length > 0 && safeTiming.initialPauseMinMs !== undefined) {
      await sleepFn(randomBetween(safeTiming.initialPauseMinMs, safeTiming.initialPauseMaxMs, delayOptions));
    }

    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      dispatchKeyboardEvent(input, 'keydown', char);
      dispatchKeyboardEvent(input, 'keypress', char);
      setValue(input, getValue(input) + char);
      dispatchInputEvent(input, char);
      dispatchKeyboardEvent(input, 'keyup', char);

      await sleepFn(randomBetween(safeTiming.typingMinMs, safeTiming.typingMaxMs, delayOptions));
      if (shouldGroupPause(safeTiming, i, text.length)) {
        await sleepFn(randomBetween(safeTiming.groupPauseMinMs, safeTiming.groupPauseMaxMs, delayOptions));
      }
      if (shouldCharacterPause(safeTiming, char, delayOptions)) {
        await sleepFn(randomBetween(safeTiming.characterPauseMinMs, safeTiming.characterPauseMaxMs, delayOptions));
      }
    }

    dispatchChangeEvent(input);
    await sleepFn(randomBetween(safeTiming.transitionMinMs, safeTiming.transitionMaxMs, delayOptions));
    return true;
  }

  return {
    defaultTiming,
    fieldTiming,
    EXACT_FIELD_TIMINGS: fieldTiming,
    DEFAULT_FIELD_TIMING: defaultTiming,
    normalizeTiming,
    getFieldTiming,
    resolveFieldTiming,
    randomBetween,
    sleep,
    getDelayOptions,
    shouldGroupPause,
    shouldCharacterPause,
    buildDelayPlan,
    typeIntoField
  };
});
