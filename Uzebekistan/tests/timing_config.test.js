'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

const timingConfig = require(path.resolve(__dirname, '..', 'timing-config.js'));
const timing = require(path.resolve(__dirname, '..', 'timing-utils.js'));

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

function testF8SpeedMultiplierHalvesEveryTypingDelayWithoutChangingCadence() {
  for (const fieldKey of Object.keys(timingConfig.EXACT_FIELD_TIMINGS)) {
    const original = timing.getFieldTiming(fieldKey, {});
    const accelerated = timing.getFieldTiming(fieldKey, { typingSpeedMultiplier: 2 });
    for (const [key, value] of Object.entries(original)) {
      if (/^(?:typing|transition|groupPause|initialPause|characterPause)(?:Min|Max)Ms$/.test(key)) {
        assert.equal(accelerated[key], Math.round(value / 2), `${fieldKey}.${key}`);
      } else {
        assert.deepEqual(accelerated[key], value, `${fieldKey}.${key}`);
      }
    }
  }
  assert.deepEqual(timing.getFieldTiming('fullName', {}), timingConfig.EXACT_FIELD_TIMINGS.fullName);
}

async function testWholeBillingValueUsesOneInputWhileCardStillTypesEachCharacter() {
  async function run(field, value, wholeValue) {
    const input = { value: '' };
    const calls = { keys: 0, inputs: [], changes: 0 };
    const config = { typingSpeedMultiplier: 2 };
    const ok = await timing.typeIntoField(input, value, timing.getFieldTiming(field, config), {
      config, wholeValue, focus: false, clearBeforeTyping: false,
      getValue: element => element.value,
      setValue: (element, next) => { element.value = next; },
      dispatchKeyboardEvent: () => { calls.keys++; },
      dispatchInputEvent: (_element, data) => { calls.inputs.push(data); },
      dispatchChangeEvent: () => { calls.changes++; },
      sleep: async () => {}, delayOptions: { deterministic: true, deterministicDelayMs: 0 }
    });
    assert.equal(ok, true);
    return calls;
  }
  const billing = await run('fullName', 'Test User', true);
  assert.deepEqual(billing.inputs, ['Test User']);
  assert.equal(billing.keys, 0);
  assert.equal(billing.changes, 1);
  const card = await run('cardNumber', '4242', false);
  assert.deepEqual(card.inputs, ['4', '2', '4', '2']);
  assert.equal(card.keys, 12);
  assert.equal(card.changes, 1);
}

async function main() {
  testBillingTimingIsTwiceAsFastAsPreviousProfile();
  testPaymentTimingRemainsUnchanged();
  testF8SpeedMultiplierHalvesEveryTypingDelayWithoutChangingCadence();
  await testWholeBillingValueUsesOneInputWhileCardStillTypesEachCharacter();
  console.log('PASS whole billing commit keeps per-character card input unchanged');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
