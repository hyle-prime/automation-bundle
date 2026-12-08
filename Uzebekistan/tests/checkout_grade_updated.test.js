'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require(path.join(__dirname, '..', 'checkout-grade.js'));
const grade = global.__SAF_CHECKOUT_GRADE__.gradeCheckoutUrl;
const url = id => 'https://chatgpt.com/checkout/openai_llc/oaics_' + id;

test('the supplied rule engine scores and ranks are preserved', () => {
  for (const [id, score, tier] of [
    ['00e9417890f344ff83dbb3598f6b98f7', 78, 'A'],
    ['7532dc591a4b43a9930a65d4c11b4ff4', 82, 'A'],
    ['417c719fb1f4449c93491711411d7429', 88, 'A'],
    ['55dd8898aed34010a8a77ddfa6cde9f0', 55, 'B'],
    ['ce2989be1d37445ca73d8de0db854d50', 94, 'S'],
    ['c37dc46e8ca04021a1f951de02327f66', 96, 'S'],
    ['d682cd1f431a4f00b3563947724f771e', 98, 'S'],
    ['7a321ccd19d14e8f8359b3fd3f8604d4', 100, 'S']
  ]) {
    const result = grade(url(id));
    assert.equal(result.score, score);
    assert.equal(result.tier, tier);
    assert.equal(result.identifier, id);
    assert.equal(result.redFlagCount, 0);
    assert.equal(Object.hasOwn(result, 'estimatedWinRate'), false);
    assert.equal(Object.hasOwn(result, 'knownDatasetMatch'), false);
  }
});

test('matching exclusion rules and invalid UUID bits stay ineligible', () => {
  for (const [id, score, flags, tier] of [
    ['d2128faa7aeb45d6be4904d3c0b7027e', 38, 1, 'C'],
    ['06086db08d7146278dcefd92b7af7d40', 32, 1, 'C'],
    ['d2df58095576482d9a000579c043360c', 8, 3, 'D'],
    ['c37dc46e8ca03021a1f951de02327f66', 5, 1, 'D'],
    ['c37dc46e8ca0402171f951de02327f66', 5, 1, 'D']
  ]) {
    const result = grade(url(id));
    assert.equal(result.tier, tier);
    assert.equal(result.score, score);
    assert.equal(result.redFlagCount, flags);
  }
});

test('query rules match the source without excluding all team links', () => {
  const base = url('c37dc46e8ca04021a1f951de02327f66');
  for (const query of ['', '?promo_campaign=team-1-month-free', '?source=fixture']) {
    const result = grade(base + query);
    assert.equal(result.tier, 'S');
    assert.equal(result.score, 96);
    assert.equal(result.redFlagCount, 0);
  }
  for (const query of ['?numSeats=5', '?business_trial=yes']) {
    const excluded = grade(base + query);
    assert.equal(excluded.tier, 'C');
    assert.equal(excluded.score, 32);
    assert.equal(excluded.redFlagCount, 1);
  }
});

test('the adapter preserves strict OAICS URL validation', () => {
  const id = 'c37dc46e8ca04021a1f951de02327f66';
  assert.equal(grade(url(id.toUpperCase())).score, 96);
  for (const value of [
    'https://chatgpt.com/checkout/openai_llc/cs_live_fixture',
    'https://example.invalid/checkout/openai_llc/oaics_' + id,
    'http://chatgpt.com/checkout/openai_llc/oaics_' + id,
    url(id.slice(1)), url(id + 'f'),
    'https://user@chatgpt.com/checkout/openai_llc/oaics_' + id,
    'https://chatgpt.com:444/checkout/openai_llc/oaics_' + id
  ]) assert.equal(grade(value), null);
});
