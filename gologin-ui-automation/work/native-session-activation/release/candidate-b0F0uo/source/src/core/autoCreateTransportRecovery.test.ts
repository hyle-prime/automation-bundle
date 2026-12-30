import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoCreateProductionSupervisor } from './autoCreateProduction.js';
import type { RuntimeSettings } from './types.js';
import type { AutoCreateNoiProductionBridge } from './autoCreateNoiProductionBridge.js';

test('existing supervisor observes Nối service recovery and loss', () => {
 let ready = false;
 const bridge = { get available() { return ready; }, verifyOfferTerminal: async () => false } as unknown as AutoCreateNoiProductionBridge;
 const supervisor = createAutoCreateProductionSupervisor({logFolder: 'logs'} as RuntimeSettings, undefined, bridge);
 assert.equal(supervisor.snapshot().noiTransportAvailable, false);
 ready = true;
 assert.equal(supervisor.snapshot().noiTransportAvailable, true);
 ready = false;
 assert.equal(supervisor.snapshot().noiTransportAvailable, false);
});

