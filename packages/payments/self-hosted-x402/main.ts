import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMainnetAccountKeyResolver } from '../account-key.ts';
import { privateFacilitatorOrigin, privateFacilitatorToken } from '../private-facilitator-config.ts';
import { checkoutConfig } from '../../../runtime/checkout-http.ts';
import { openReadinessDatabase, readGateFile } from '../../../runtime/extraction-readiness.ts';
import { invokedDirectly } from '../../../runtime/node-entrypoint.ts';
import { checkoutOrderAuthority } from './authority.ts';
import { NETWORK, configuredSigner } from './sdk.ts';
import { createPrivateHederaServer } from './service.ts';

export function facilitatorSettings(env: NodeJS.ProcessEnv) {
  const origin = privateFacilitatorOrigin(env.NOGRA_PRIVATE_FACILITATOR_ORIGIN);
  const token = privateFacilitatorToken(env.NOGRA_PRIVATE_FACILITATOR_TOKEN);
  const checkout = checkoutConfig(env);
  const mode = env.NOGRA_PRIVATE_FACILITATOR_MODE ?? 'verify-only';
  const keyFile = env.NOGRA_PRIVATE_FACILITATOR_KEY_FILE;
  const ledgerFile = env.NOGRA_PRIVATE_FACILITATOR_SETTLEMENT_DB;
  if ((mode !== 'verify-only' && mode !== 'settle-approved') ||
      (mode === 'verify-only' && (keyFile !== undefined || ledgerFile !== undefined)) ||
      (mode === 'settle-approved' && (!keyFile || !ledgerFile))) throw new Error('Invalid facilitator mode');
  return { origin, token, checkout, mode, keyFile, ledgerFile };
}

function readPrivateKey(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || !stat.size || stat.size > 512 ||
        stat.uid !== process.getuid?.()) throw new Error('Invalid facilitator credential file');
    const key = Buffer.alloc(513);
    const read = readSync(fd, key);
    if (read !== stat.size) throw new Error('Unreadable facilitator credential file');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(key.subarray(0, read)).trim();
    key.fill(0);
    if (!text) throw new Error('Empty facilitator credential file');
    return text;
  } finally { closeSync(fd); }
}

function openPrivateSettlementLedger(file: string, ordersFile: string) {
  const dir = realpathSync(dirname(file));
  const owner = statSync(dir);
  const path = join(dir, basename(file));
  if (owner.uid !== process.getuid?.() || (owner.mode & 0o077) !== 0 || path === realpathSync(ordersFile)) {
    throw new Error('Use an independent private settlement directory');
  }
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    const orders = statSync(ordersFile);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 ||
        (info.ino === orders.ino && info.dev === orders.dev)) throw new Error('Expected an independent private settlement ledger');
  } finally { closeSync(fd); }
  const ledger = new DatabaseSync(path);
  ledger.exec('PRAGMA busy_timeout=5000');
  return ledger;
}

if (invokedDirectly(import.meta)) {
  try {
    const [ordersFile, gateFile] = process.argv.slice(2);
    if (!ordersFile || !gateFile || process.argv.length !== 4) {
      throw new Error('Usage: node main.ts ORDERS_DB READINESS_CONFIG');
    }
    const settings = facilitatorSettings(process.env);
    const gate = readGateFile(gateFile);
    if (settings.mode === 'settle-approved' && (!gate.allowNewCheckout || !gate.verifyEvidenceFile)) {
      throw new Error('Settlement mode needs an approved order with private verification evidence');
    }
    process.umask(0o077);
    const orders = openReadinessDatabase(ordersFile);
    const ledger = settings.ledgerFile ? openPrivateSettlementLedger(settings.ledgerFile, ordersFile) : undefined;
    const resolveKey = createMainnetAccountKeyResolver(fetch);
    const { checkout } = settings;
    const sdk = configuredSigner(checkout.feePayer, () => resolveKey(checkout.feePayer, NETWORK),
      settings.keyFile ? readPrivateKey(settings.keyFile) : undefined);
    const server = createPrivateHederaServer({ ...settings, feePayer: checkout.feePayer, recipient: checkout.recipient, sdk,
      resolveKey, authorize: checkoutOrderAuthority(orders, gateFile, checkout), settlementLedger: ledger });
    server.once('error', () => { console.error('Private facilitator listener unavailable.'); process.exitCode = 1; });
    server.once('close', () => { orders.close(); if (ledger) ledger.close(); });
    server.listen(Number(new URL(settings.origin).port), '127.0.0.1', () => {
      console.log(`Private Hedera facilitator listening on ${settings.origin} (${settings.mode}).`);
      const stop = () => server.close();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  } catch {
    console.error('Private facilitator startup failed. Check loopback settings, merchant, sponsor and approval.');
    process.exitCode = 1;
  }
}
