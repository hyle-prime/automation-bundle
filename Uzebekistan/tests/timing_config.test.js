'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

const timingConfig = require(path.resolve(__dirname, '..', 'timing-config.js'));

function testBillingTimingIsTwiceAsFastAsPreviousProfile() {
  const expectedBillingTimings = {
    fullName: { typingMinMs: 12, typingMaxMs: 25, transitionMinMs: 60, transitionMaxMs: 120 },
    country: { typingMinMs: 18, typingMaxMs: 35, transitionMinMs: 150, transitionMaxMs: 250 },
    state: { typingMinMs: 15, typingMaxMs: 30, transitionMinMs: 110, transitionMaxMs: 190 },
    city: { typingMinMs: 12, typingMaxMs: 25, transitionMinMs: 60, transitionMaxMs: 120 },
    address1: {
      typingMinMs: 12,
      typingMaxMs: 28,
      transitionMinMs: 80,
      transitionMaxMs: 150,
      characterPauseMinMs: 30,
      characterPauseMaxMs: 60
    },
    address2: { typingMinMs: 12, typingMaxMs: 28, transitionMinMs: 60, transitionMaxMs: 120 },
    postalCode: { typingMinMs: 15, typingMaxMs: 28, transitionMinMs: 75, transitionMaxMs: 140 }
  };

  for (const [fieldKey, expected] of Object.entries(expectedBillingTimings)) {
    assert.deepEqual(
      Object.fromEntries(
        Object.keys(expected).map((key) => [key, timingConfig.EXACT_FIELD_TIMINGS[fieldKey][key]])
      ),
      expected,
      fieldKey
    );
  }
}

function testPaymentTimingRemainsUnchanged() {
  assert.deepEqual(timingConfig.EXACT_FIELD_TIMINGS.cardNumber, {
    typingMinMs: 45,
    typingMaxMs: 80,
    transitionMinMs: 250,
    transitionMaxMs: 450,
    groupPauseEvery: 4,
    groupPauseMinMs: 100,
    groupPauseMaxMs: 180
  });
  assert.deepEqual(timingConfig.EXACT_FIELD_TIMINGS.cardExpiry, {
    typingMinMs: 45,
    typingMaxMs: 80,
    transitionMinMs: 200,
    transitionMaxMs: 350,
    groupPauseEvery: 2,
    groupPauseMinMs: 80,
    groupPauseMaxMs: 140
  });
  assert.deepEqual(timingConfig.EXACT_FIELD_TIMINGS.cardCvc, {
    typingMinMs: 45,
    typingMaxMs: 80,
    transitionMinMs: 220,
    transitionMaxMs: 400,
    initialPauseMinMs: 100,
    initialPauseMaxMs: 180
  });
}

function main() {
  testBillingTimingIsTwiceAsFastAsPreviousProfile();
  testPaymentTimingRemainsUnchanged();
  console.log('PASS billing timing acceleration keeps payment timing unchanged');
}

main();
