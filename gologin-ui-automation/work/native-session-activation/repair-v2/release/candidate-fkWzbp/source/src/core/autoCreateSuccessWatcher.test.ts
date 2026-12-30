import test from 'node:test';
import assert from 'node:assert/strict';
import { watchAutoCreateSuccessAccount } from './autoCreatePaymentSuccess.js';

async function observe(readings: Array<boolean | Error>) {
  let current = true, callbacks = 0;
  const watcher = await watchAutoCreateSuccessAccount({ email: 'owned@example.test',
    shouldContinue: () => current,
    readSaved: async () => {
      const value = readings.shift();
      if (value instanceof Error) throw value;
      return value!;
    },
    wait: async () => { if (!readings.length) current = false; },
    onSuccess: () => { callbacks++; }
  });
  await watcher.completion;
  return callbacks;
}

test('a new saved companion receipt finalizes even with no browser event', async () => {
  assert.equal(await observe([false, false, true]), 1);
});
test('a historical email does not authorize closing a new profile', async () => {
  assert.equal(await observe([true, true, true]), 0);
});
test('a temporary file read failure preserves the absent baseline', async () => {
  assert.equal(await observe([false, new Error('locked'), true]), 1);
});
test('an unknown initial read cannot promote an existing email to fresh success', async () => {
  assert.equal(await observe([new Error('locked'), true, true]), 0);
});
test('owner loss while reading a new receipt prevents cleanup', async () => {
  let current = true, calls = 0, finalized = false;
  const watcher = await watchAutoCreateSuccessAccount({ email: 'owned@example.test',
    shouldContinue: () => current, wait: async () => undefined,
    readSaved: async () => { if (++calls === 1) return false; current = false; return true; },
    onSuccess: () => { finalized = true; }
  });
  await watcher.completion;
  assert.equal(finalized, false);
});
test('a stopped run does not keep polling for a receipt', async () => {
  let reads = 0;
  const watcher = await watchAutoCreateSuccessAccount({ email: 'owned@example.test',
    shouldContinue: () => false,
    readSaved: async () => { reads++; return false; },
    wait: async () => { throw Error('unexpected poll'); }, onSuccess: () => { throw Error('unexpected cleanup'); }
  });
  await watcher.completion;
  assert.equal(reads, 1);
});
