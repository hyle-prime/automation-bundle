import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

for (const [mode, expected] of [['0', 38476], ['1', 38477]] as const) {
  test(`bootstrap URL and bridge use the same port with companion mode ${mode}`, () => {
    const code = `import {quickCreateNoiBootstrapUrl} from './src/core/quickCreateService.ts';
      import {DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT} from './src/core/chatgptExtensionBridge.ts';
      const u = new URL(quickCreateNoiBootstrapUrl('a'.repeat(48),'b'.repeat(48)));
      process.stdout.write(JSON.stringify({urlPort:Number(u.searchParams.get('gla_port')),bridgePort:DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT}));`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      env: { ...process.env, NOI_USE_VERIFIED_COMPANION: mode }, encoding: 'utf8'
    });
    assert.deepEqual(JSON.parse(output), { urlPort: expected, bridgePort: expected });
  });
}
