(function initStripeAutofillTimingConfig(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.StripeAutofillTimingConfig = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createStripeAutofillTimingConfig() {
  // typingMinMs / typingMaxMs define the delay range between characters.
  // transitionMinMs / transitionMaxMs define the delay range after a field is
  // completed before moving to the next field.
  const DEFAULT_FIELD_TIMING = Object.freeze({
    typingMinMs: 30,
    typingMaxMs: 60,
    transitionMinMs: 150,
    transitionMaxMs: 300
  });

  const EXACT_FIELD_TIMINGS = Object.freeze({
    cardNumber: Object.freeze({
      typingMinMs: 45,
      typingMaxMs: 80,
      transitionMinMs: 250,
      transitionMaxMs: 450,
      groupPauseEvery: 4,
      groupPauseMinMs: 100,
      groupPauseMaxMs: 180
    }),
    cardExpiry: Object.freeze({
      typingMinMs: 45,
      typingMaxMs: 80,
      transitionMinMs: 200,
      transitionMaxMs: 350,
      groupPauseEvery: 2,
      groupPauseMinMs: 80,
      groupPauseMaxMs: 140
    }),
    cardCvc: Object.freeze({
      typingMinMs: 45,
      typingMaxMs: 80,
      transitionMinMs: 220,
      transitionMaxMs: 400,
      initialPauseMinMs: 100,
      initialPauseMaxMs: 180
    }),
    fullName: Object.freeze({
      typingMinMs: 12,
      typingMaxMs: 25,
      transitionMinMs: 60,
      transitionMaxMs: 120
    }),
    country: Object.freeze({
      typingMinMs: 18,
      typingMaxMs: 35,
      transitionMinMs: 150,
      transitionMaxMs: 250
    }),
    state: Object.freeze({
      typingMinMs: 15,
      typingMaxMs: 30,
      transitionMinMs: 110,
      transitionMaxMs: 190
    }),
    city: Object.freeze({
      typingMinMs: 12,
      typingMaxMs: 25,
      transitionMinMs: 60,
      transitionMaxMs: 120
    }),
    address1: Object.freeze({
      typingMinMs: 12,
      typingMaxMs: 28,
      transitionMinMs: 80,
      transitionMaxMs: 150,
      characterPauseCharacters: Object.freeze([',', ' ']),
      characterPauseMinMs: 30,
      characterPauseMaxMs: 60,
      characterPauseChance: 0.15
    }),
    address2: Object.freeze({
      typingMinMs: 12,
      typingMaxMs: 28,
      transitionMinMs: 60,
      transitionMaxMs: 120
    }),
    postalCode: Object.freeze({
      typingMinMs: 15,
      typingMaxMs: 28,
      transitionMinMs: 75,
      transitionMaxMs: 140
    })
  });

  function getFieldTiming(fieldName) {
    return EXACT_FIELD_TIMINGS[fieldName] || DEFAULT_FIELD_TIMING;
  }

  return {
    DEFAULT_FIELD_TIMING,
    EXACT_FIELD_TIMINGS,
    getFieldTiming
  };
});
