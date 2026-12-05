// Build the native CLI helpers for Debian 13's Node 20 runtime.
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const app = new URL('../', import.meta.url);
const out = new URL('native-dist/', app);
await mkdir(out, { recursive: true });
await build({ entryPoints: [fileURLToPath(new URL('../../packages/payments/market-buyer.ts', app))],
  outfile: fileURLToPath(new URL('market-buyer.mjs', out)), platform: 'node', target: 'node20', format: 'esm',
  bundle: true, alias: { 'jsonc-parser': fileURLToPath(new URL('node_modules/jsonc-parser/lib/esm/main.js', app)) } });
await copyFile(new URL('node_modules/jsonc-parser/LICENSE.md', app), new URL('jsonc-parser.LICENSE', out));
await build({ entryPoints: [fileURLToPath(new URL('../../packages/discovery/cli.ts', app))],
  outfile: fileURLToPath(new URL('hol-search.mjs', out)), platform: 'node', target: 'node20', format: 'esm', bundle: true });
await build({ entryPoints: [fileURLToPath(new URL('scripts/native-wallet-bridge.ts', app))],
  outfile: fileURLToPath(new URL('native-wallet.mjs', out)), platform: 'node', target: 'node20', format: 'esm',
  bundle: true, external: ['@hiero-ledger/sdk'], alias: { 'jsonc-parser': fileURLToPath(new URL('node_modules/jsonc-parser/lib/esm/main.js', app)) } });
await build({ entryPoints: [fileURLToPath(new URL('scripts/native-ens-registration-bridge.ts', app))],
  outfile: fileURLToPath(new URL('native-ens-registration.mjs', out)), platform: 'node', target: 'node20', format: 'esm',
  bundle: true, nodePaths: [fileURLToPath(new URL('node_modules/', app))] });
await build({ entryPoints: [fileURLToPath(new URL('scripts/run-native-treasury-preview.ts', app))],
  outfile: fileURLToPath(new URL('native-treasury-preview.mjs', out)), platform: 'node', target: 'node20', format: 'esm',
  bundle: true, define: { 'import.meta.main': 'false' },
  alias: { 'jsonc-parser': fileURLToPath(new URL('node_modules/jsonc-parser/lib/esm/main.js', app)) } });
for (const [module, filename] of [['viem', 'viem.LICENSE'], ['@noble/hashes', 'noble-hashes.LICENSE']]) {
  await copyFile(new URL(`node_modules/${module}/LICENSE`, app), new URL(filename, out));
}
