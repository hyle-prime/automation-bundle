import { build } from 'esbuild';
import { resolve } from 'node:path';

// Build the unchanged ESM SDK and its integration into each classic MV3 worker.
// Usage: node scripts/build-noi-integrations.mjs <extension-root> [...roots]
const roots = process.argv.slice(2);
if (!roots.length) throw new Error('Supply at least one extension directory.');
for (const root of roots) {
  await build({
    entryPoints: [resolve(root, 'noi-integration.mjs')],
    outfile: resolve(root, 'noi-integration.js'),
    bundle: true, format: 'iife', globalName: 'NoiProxyIntegration',
    platform: 'browser', target: 'chrome120', legalComments: 'inline'
  });
}
console.log(`Built Nối integration for ${roots.length} extension(s).`);
