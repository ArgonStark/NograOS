import { constants } from 'node:fs';
import { lstat, open, mkdir, readdir, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transaction } from '@hiero-ledger/sdk';
import { createMainnetAccountKeyResolver } from './account-key.ts';
import { prepareNativeTreasury } from './native-treasury-prepare.ts';
import { createOwnerWallet } from './native-wallet.ts';
import type { OwnerContext, WalletDependencies } from './native-wallet.ts';
import { createSpendPolicy } from './native-wallet-spend.ts';
import { verifyEvidence } from './treasury-agent.ts';
import { ExecutorError, journal, mainnetSubmitter, payerSigned, readApproval, submitSigned } from './treasury-executor.ts';
import type { Submitter } from './treasury-executor.ts';
import { reconcileSwap } from './treasury-reconcile.ts';

type Evidence = Parameters<typeof prepareNativeTreasury>[0];
type Draft = Awaited<ReturnType<typeof prepareNativeTreasury>>;
type ReceiptInput = Parameters<typeof reconcileSwap>[0];

type TransactionDependencies = NonNullable<Parameters<typeof prepareNativeTreasury>[2]> & {
  resolver?: WalletDependencies['resolver'];
  verifySignature?: typeof payerSigned;
  submit?: Submitter;
  reconcile?: typeof reconcileSwap;
};

const sha256Pattern = /^[0-9a-f]{64}$/;
const recordLimit = 96 * 1024;

async function privateDir(path: string, ownerUid: number) {
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== ownerUid || (stat.mode & 0o077) !== 0) {
    throw new ExecutorError('private_wallet_directory_required');
  }
}

function evidenceFile(root: string, id: string) {
  if (!sha256Pattern.test(id)) throw new ExecutorError('invalid_evidence_id');
  return join(root, id + '.json');
}

async function preserveEvidence(path: string, state: ReceiptInput) {
  const serialized = Buffer.from(JSON.stringify(state) + '\n');
  if (serialized.length > recordLimit) throw new ExecutorError('invalid_evidence_record');
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(serialized);
    await handle.sync();
  } finally { await handle.close(); }
  const base = await open(dirname(path), 'r');
  try { await base.sync(); } finally { await base.close(); }
}

function submissionState(draft: Draft, status: string) {
  return { kind: 'nogra_native_treasury_submission_v1', evidence_sha256: draft.approval.evidence_sha256,
    transaction_id: draft.prepared.transaction_id, status };
}

export async function executeNativeTreasury(walletDir: string, rawEvidence: unknown, consent: string,
  passphrase: Uint8Array, owner: OwnerContext, deps: TransactionDependencies = {}) {
  const now = deps.now ?? Date.now;
  const evidence = rawEvidence as Evidence;
  if (!verifyEvidence(evidence) || !evidence.report.intent || !evidence.report.intent_sha256 ||
      evidence.report.source !== 'mainnet_read_only' || consent !== 'SWAP ' + evidence.report.intent_sha256.slice(0, 12)) {
    throw new ExecutorError('owner_consent_required');
  }
  if (process.geteuid?.() !== owner.ownerUid || now() >= owner.expiresAtMs) {
    throw new ExecutorError('owner_context_expired');
  }
  await privateDir(walletDir, owner.ownerUid);
  const receipts = join(walletDir, 'treasury-native');
  await privateDir(receipts, owner.ownerUid);
  const claimPath = evidenceFile(receipts, evidence.evidence_sha256);
  const lock = claimPath + '.lock';
  try { await mkdir(lock, { mode: 0o700 }); } catch { throw new ExecutorError('execution_in_progress'); }

  try {
    const existing = await lstat(claimPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) throw new ExecutorError('decision_already_used');
    const draft = await prepareNativeTreasury(evidence, consent.slice(5), { observe: deps.observe, simulate: deps.simulate, now });
    const approved = draft.approval;
    const { prepared } = draft;
    const recipient = approved.recipient_evm.toLowerCase();
    const accountId = approved.payer_account;
    const missionId = 'decision-' + evidence.evidence_sha256.slice(0, 32);
    const policy = createSpendPolicy({
      network: 'hedera:mainnet', accountId, agentId: 'treasury', missionIds: [missionId], recipients: [recipient],
      maxPerTxTinybar: approved.maximum_total_debit_tinybar,
      maxPerMissionTinybar: approved.maximum_total_debit_tinybar,
      maxFeeTinybar: approved.maximum_network_fee_tinybar,
      maxPerAgentDayTinybar: evidence.report.operator_policy.max_total_debit_tinybar,
    });
    const wallet = createOwnerWallet(join(walletDir, 'hedera-' + accountId + '.encrypted.json'),
      { now, resolver: deps.resolver ?? createMainnetAccountKeyResolver(fetch) });
    const deadline = prepared.deadline_unix_s * 1000;
    const signed = await wallet.signPreparedTreasurySwap({
      request: {
        kind: 'nograos_treasury_swap_v1', network: 'hedera:mainnet', asset: 'HBAR', router: prepared.contract,
        transactionSha256: draft.unsigned_sha256, accountId, agentId: 'treasury', missionId, recipient,
        amountTinybar: prepared.payable_tinybar, maxFeeTinybar: prepared.max_fee_tinybar,
        nonce: draft.approval_sha256, expiresAtMs: deadline,
      },
      unsignedBytes: Buffer.from(draft.unsigned_b64, 'base64'), validStartMs: draft.prepared_at_ms - 5_000,
      routerDeadlineUnixS: prepared.deadline_unix_s, minimumOutUsdcAtomic: prepared.minimum_out_usdc_atomic,
    }, policy, passphrase, owner);

    const sdkLog = journal(join(receipts, 'submit.jsonl'), join(receipts, 'claims'));
    const submit = deps.submit ?? mainnetSubmitter;
    const verify = deps.verifySignature ?? payerSigned;
    try {
      await preserveEvidence(claimPath, { evidence, approval: approved, approval_sha256: draft.approval_sha256, prepared });
      const transaction = Transaction.fromBytes(signed);
      const result = await submitSigned(transaction, draft.approval_sha256, prepared, sdkLog, async tx => {
        if (now() >= deadline || now() >= owner.expiresAtMs) return { status: 'EXPIRED_BEFORE_SUBMISSION' };
        return submit(tx);
      }, now(), tx => verify(tx, accountId));
      return submissionState(draft, result.status);
    } catch (error) {
      // The exact decision stays spent; lookup uses the saved transaction ID even if the SDK timed out.
      if (error instanceof ExecutorError && error.code === 'submission_failed') {
        return submissionState(draft, 'UNKNOWN');
      }
      throw error;
    } finally { signed.fill(0); }
  } finally { await rmdir(lock); }
}

export async function nativeTreasuryReceipt(walletDir: string, id: string, ownerUid: number,
  reconcile: typeof reconcileSwap = reconcileSwap) {
  if (process.geteuid?.() !== ownerUid) throw new ExecutorError('owner_context_expired');
  const receipts = join(walletDir, 'treasury-native');
  const folder = await lstat(receipts).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!folder || !folder.isDirectory() || folder.uid !== ownerUid || (folder.mode & 0o077) !== 0) {
    throw new ExecutorError('no_saved_decision');
  }
  if (id === 'latest') {
    const candidates = (await readdir(receipts)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
    const newest = (await Promise.all(candidates.map(async name => ({ name,
      lastWrite: (await lstat(join(receipts, name))).mtimeMs,
    })))).sort((left, right) => right.lastWrite - left.lastWrite)[0];
    if (!newest) throw new ExecutorError('no_saved_decision');
    id = newest.name.slice(0, -5);
  }
  const path = evidenceFile(receipts, id);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let input: ReceiptInput;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== ownerUid || (stat.mode & 0o077) !== 0 || stat.nlink !== 1 || stat.size > recordLimit) {
      throw new ExecutorError('invalid_evidence_record');
    }
    const bytes = Buffer.alloc(recordLimit + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead > recordLimit) throw new ExecutorError('invalid_evidence_record');
    input = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
  if (!verifyEvidence(input.evidence) || input.evidence.evidence_sha256 !== id) {
    throw new ExecutorError('invalid_evidence_record');
  }
  readApproval(input, input.evidence as Evidence);
  return reconcile(input);
}
