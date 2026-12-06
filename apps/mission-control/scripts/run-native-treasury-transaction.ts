import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { liveSession, ownerWalletDirectory } from './native-owner-environment.ts';
import { executeNativeTreasury, nativeTreasuryReceipt } from '../../../packages/payments/native-treasury-transaction.ts';
import { ExecutorError } from '../../../packages/payments/treasury-executor.ts';

const packetLimit = 96 * 1024 + 1024 + 1;

async function execute(ownerUid: number) {
  const input = Buffer.alloc(packetLimit);
  let length = 0;
  try {
    for await (const chunk of process.stdin) {
      try {
        if (length + chunk.length > packetLimit) throw new ExecutorError('request_too_large');
        chunk.copy(input, length);
        length += chunk.length;
      } finally { chunk.fill(0); }
    }
    const frame = input.subarray(0, length);
    const split = frame.indexOf(10);
    if (split < 1 || length - split - 1 < 12 || length - split - 1 > 1024) {
      throw new ExecutorError('invalid_owner_packet');
    }
    const { evidence, consent } = JSON.parse(frame.subarray(0, split).toString('utf8'));
    return await executeNativeTreasury(ownerWalletDirectory(), evidence, consent, frame.subarray(split + 1),
      { ownerUid, expiresAtMs: Date.now() + 120_000 });
  } finally { input.fill(0); }
}

try {
  process.umask(0o077);
  const ownerUid = process.geteuid?.();
  const [operation, argument, ...extra] = process.argv.slice(2);
  if (!ownerUid || extra.length) throw new ExecutorError('invalid_owner_context');
  if (await liveSession()) throw new ExecutorError('installed_system_required');
  setDefaultAutoSelectFamilyAttemptTimeout(2000);
  let result;
  if (operation === 'execute' && argument === undefined) result = await execute(ownerUid);
  else if (operation === 'receipt' && argument) result = await nativeTreasuryReceipt(ownerWalletDirectory(), argument, ownerUid);
  else throw new ExecutorError('invalid_operation');
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const code = error instanceof ExecutorError && /^[a-z0-9_]{1,60}$/.test(error.code)
    ? error.code : 'wallet_or_submission_unavailable';
  process.stdout.write(JSON.stringify({ error: code }) + '\n');
  process.exitCode = 2;
}
