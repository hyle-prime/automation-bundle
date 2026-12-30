import test from 'node:test';
import assert from 'node:assert/strict';
import * as storage from './autoCreatePaymentSuccess.js';

test('persistent read faults are visible once and poll at bounded backoff without closing', async () => {
  const delays: number[] = [], warnings: string[] = [];
  let reads = 0, stops = 0;
  const options = {
    email: 'synthetic@example.invalid',
    shouldContinue: () => reads < 10,
    wait: async (ms?: number) => { delays.push(ms ?? 0); },
    readSaved: async () => { reads++; throw new Error('private synthetic value'); },
    onStorageWarning: (stage: string) => { warnings.push(stage); },
    onSuccess: () => { stops++; }
  };
  await (await storage.watchAutoCreateSuccessAccount(options)).completion;
  assert.equal(stops, 0);
  assert.equal(reads, 10);
  assert.deepEqual(warnings, ['success_receipt_read_unavailable']);
  assert.deepEqual(delays, [2000,4000,8000,16000,30000,30000,30000,30000,30000]);
});

test('recovery preserves known absent baseline and resets read backoff', async () => {
  const delays: number[] = [], warnings: string[] = [];
  let reads = 0, stops = 0;
  const options = {
    email: 'synthetic@example.invalid',
    shouldContinue: () => reads < 8,
    wait: async (ms?: number) => { delays.push(ms ?? 0); },
    readSaved: async () => {
      reads++;
      if ([2,3,5].includes(reads)) throw new Error('locked');
      return reads === 6;
    },
    onStorageWarning: (stage: string) => { warnings.push(stage); },
    onSuccess: () => { stops++; }
  };
  await (await storage.watchAutoCreateSuccessAccount(options)).completion;
  assert.equal(stops, 1);
  assert.deepEqual(delays, [2000,2000,4000,2000,2000]);
  assert.deepEqual(warnings, ['success_receipt_read_unavailable','success_receipt_read_unavailable']);
});
test('late confirmation after an outage waits for evidence and queues once', async () => {
  let reads = 0, stops = 0;
  const warnings: string[] = [];
  const result = await storage.finalizeAutoCreatePaymentSuccess({
    email: 'synthetic@example.invalid', wait: async () => undefined,
    confirmAccountSaved: () => storage.waitForAutoCreateSuccessReceipt({
      shouldContinue: () => reads < 26,
      wait: async () => undefined,
      readSaved: async () => {
        if (++reads < 8) throw Error('private synthetic value');
        return reads === 25;
      },
      onStorageWarning: stage => { warnings.push(stage); }
    }),
    stopProfile: async () => { assert.equal(reads, 25); stops++; }
  });
  assert.equal(result, 'already_present');
  assert.equal(stops, 1);
  assert.deepEqual(warnings, ['success_receipt_read_unavailable','success_receipt_pending']);
});

test('retired owner cannot use a late receipt during recovery', async () => {
  let active = true;
  assert.equal(await storage.waitForAutoCreateSuccessReceipt({
    shouldContinue: () => active,
    readSaved: async () => { active = false; return true; },
    wait: async () => assert.fail('must not retry')
  }), false);
});
