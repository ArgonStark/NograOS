import { readFileSync } from 'node:fs';
import { mainnetMirror, mirrorTransactionId } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import { readBoundedText } from './json-response.ts';
import { route } from './treasury-decision.ts';
import { readTreasuryAccount } from './treasury-observer.ts';
import type { AccountState } from './treasury-observer.ts';
import { readApproval } from './treasury-executor.ts';
import type { Approval, Prepared } from './treasury-executor.ts';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const evm = (id: string) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
const topic = (address: string) => '0x' + address.slice(2).toLowerCase().padStart(64, '0');

type Input = {
  evidence: { evidence_sha256: string; report: { selected: string; account: Partial<AccountState> } };
  approval: Approval;
  approval_sha256: string;
  prepared: Prepared;
};

async function getJson(read: MirrorNodeReader, path: string, timeoutMs: number) {
  const url = mainnetMirror + path;
  const response = await read(new Request(url, { method: 'GET', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs) }));
  if (response.status === 404) return null;
  const text = response.status === 200 && response.body && !response.redirected
    ? await readBoundedText(response.body, 256 * 1024) : null;
  if (text === null) throw new Error('Mirror unavailable');
  return JSON.parse(text);
}

export async function reconcileSwap(input: Input, read: MirrorNodeReader = fetch, timeoutMs = 8_000) {
  const { approval, prepared } = input;
  const before = input.evidence.report.account;
  const reportedPayer = before.account === approval.payer_account ? before.evm_address?.toLowerCase() : undefined;
  const payerAddresses = [evm(approval.payer_account)];
  if (reportedPayer && /^0x[0-9a-f]{40}$/.test(reportedPayer)) payerAddresses.push(reportedPayer);

  const mirrorId = mirrorTransactionId(prepared.transaction_id);
  const base = {
    kind: 'treasury_reconciliation_v1',
    network: route.network,
    transaction_id: prepared.transaction_id,
    evidence_sha256: input.evidence.evidence_sha256,
    approval_sha256: input.approval_sha256,
    decision: input.evidence.report.selected,
  };
  if (!mirrorId) return { ...base, status: 'invalid_transaction_id', checks: [] };

  let transactions, contract, after: AccountState | string;
  try {
    [transactions, contract, after] = await Promise.all([
      getJson(read, `/api/v1/transactions/${mirrorId}?nonce=0&scheduled=false`, timeoutMs),
      getJson(read, `/api/v1/contracts/results/${mirrorId}?nonce=0`, timeoutMs),
      readTreasuryAccount(approval.payer_account, read, timeoutMs),
    ]);
  } catch {
    return { ...base, status: 'provider_unavailable', checks: [] };
  }
  // A retried submission leaves DUPLICATE_TRANSACTION rows under the same ID; only the real parent counts.
  const record = (transactions?.transactions ?? []).filter(
    (row: { transaction_id?: string; nonce?: number; result?: string }) =>
      row.transaction_id === mirrorId && row.nonce === 0 && row.result !== 'DUPLICATE_TRANSACTION');
  if (!transactions || record.length === 0) return { ...base, status: 'pending', checks: [] };
  if (record.length !== 1) return { ...base, status: 'mismatch', checks: [{ name: 'single_parent_record', ok: false }] };
  const tx = record[0];
  const consensus = tx.consensus_timestamp;
  const hashscan = `https://hashscan.io/mainnet/transaction/${consensus}`;
  const fee = BigInt(tx.charged_tx_fee ?? -1);
  const payerSum = (rows: { account: string; amount: number }[] | undefined) => (rows ?? [])
    .filter(row => row.account === approval.payer_account).reduce((sum, row) => sum + BigInt(row.amount), 0n);
  // A pending staking reward paid out in the same transaction is not part of the swap debit.
  const reward = payerSum(tx.staking_reward_transfers);
  const payerNet = payerSum(tx.transfers) - reward;

  const succeeded = tx.result === 'SUCCESS' && contract?.result === 'SUCCESS';
  const words = typeof contract?.call_result === 'string' && /^0x[0-9a-f]{256}$/i.test(contract.call_result)
    ? contract.call_result.slice(2).match(/.{64}/g).map((word: string) => BigInt('0x' + word)) : null;
  const callOut = words && words[0] === 32n && words[1] === 2n ? words[3] : null;
  const usdcLogs = (contract?.logs ?? []).filter((log: { address?: string; topics?: string[] }) =>
    log.address?.toLowerCase() === evm(route.output_asset) && log.topics?.[0] === TRANSFER_TOPIC &&
    log.topics?.[2]?.toLowerCase() === topic(approval.recipient_evm));
  const logOut = usdcLogs.length === 1 ? BigInt(usdcLogs[0].data) : null;
  const amountIn = BigInt(prepared.payable_tinybar);

  const checks = [
    { name: 'prepared_within_approval', ok: prepared.payable_tinybar === approval.amount_in_tinybar &&
      prepared.contract === approval.router &&
      BigInt(prepared.minimum_out_usdc_atomic) >= BigInt(approval.minimum_out_usdc_atomic) &&
      BigInt(prepared.max_fee_tinybar) <= BigInt(approval.maximum_network_fee_tinybar) &&
      BigInt(prepared.payable_tinybar) + BigInt(prepared.max_fee_tinybar) <= BigInt(approval.maximum_total_debit_tinybar) },
    { name: 'contract_is_router', ok: tx.entity_id === prepared.contract && tx.name === 'CONTRACTCALL' },
    { name: 'memo_matches_approval', ok: tx.memo_base64 === Buffer.from(prepared.memo).toString('base64') },
    { name: 'calldata_matches_prepared', ok: contract?.function_parameters === '0x' + prepared.calldata },
    { name: 'sender_is_payer', ok: typeof contract?.from === 'string' && payerAddresses.includes(contract.from.toLowerCase()) },
    { name: 'payable_matches', ok: String(contract?.amount) === prepared.payable_tinybar },
    { name: 'fee_within_cap', ok: fee >= 0n && fee <= BigInt(prepared.max_fee_tinybar) },
    { name: 'payer_debit_is_amount_plus_fee', ok: payerNet === -(succeeded ? amountIn + fee : fee) },
  ];
  if (succeeded) {
    checks.push(
      { name: 'router_spent_exact_input', ok: words?.[2] === amountIn },
      { name: 'output_at_least_minimum', ok: callOut !== null && callOut >= BigInt(prepared.minimum_out_usdc_atomic) },
      { name: 'usdc_transfer_log_matches', ok: callOut !== null && logOut === callOut },
    );
  }
  const afterState = typeof after === 'string' ? null : after;
  const received = succeeded ? callOut ?? 0n : 0n;
  const expectedHbar = before.hbar_tinybar === undefined ? null
    : BigInt(before.hbar_tinybar) - (succeeded ? amountIn : 0n) - fee + reward;
  const expectedUsdc = before.usdc_atomic === undefined ? null : BigInt(before.usdc_atomic) + received;
  const balances = afterState && expectedHbar !== null && expectedUsdc !== null
    ? (BigInt(afterState.hbar_tinybar) === expectedHbar && BigInt(afterState.usdc_atomic) === expectedUsdc
      ? 'exact' : 'other_activity') : 'unavailable';

  const status = checks.every(check => check.ok) ? (succeeded ? 'reconciled' : 'failed_on_chain') : 'mismatch';
  return {
    ...base,
    status,
    result: tx.result,
    contract_result: contract?.result ?? null,
    consensus_timestamp: consensus,
    hashscan,
    receipt: {
      charged_fee_tinybar: fee.toString(),
      gas_used: contract?.gas_used ?? null,
      hbar_debited_tinybar: (-payerNet).toString(),
      usdc_received_atomic: received.toString(),
      minimum_out_usdc_atomic: prepared.minimum_out_usdc_atomic,
      approved_minimum_out_usdc_atomic: approval.minimum_out_usdc_atomic,
    },
    before: { hbar_tinybar: before.hbar_tinybar ?? null, usdc_atomic: before.usdc_atomic ?? null },
    after: afterState && { hbar_tinybar: afterState.hbar_tinybar, usdc_atomic: afterState.usdc_atomic },
    expected_after: { hbar_tinybar: expectedHbar?.toString() ?? null, usdc_atomic: expectedUsdc?.toString() ?? null },
    balances,
    checks,
  };
}

if (import.meta.main) {
  const [evidencePath, approvalPath, journalPath, ...extra] = process.argv.slice(2);
  try {
    if (!journalPath || extra.length) throw new RangeError();
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    const { approval, approval_sha256 } = readApproval(JSON.parse(readFileSync(approvalPath, 'utf8')), evidence);
    const entries = readFileSync(journalPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(entry => entry.approval_sha256 === approval_sha256);
    const submitted = entries.find(entry => entry.stage === 'submitting');
    const prepared = entries.find(entry => entry.stage === 'prepared' &&
      entry.prepared.transaction_id === submitted?.transaction_id)?.prepared;
    if (!submitted || !prepared) throw new RangeError();
    const report = await reconcileSwap({ evidence, approval, approval_sha256, prepared });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === 'reconciled' ? 0 : 1;
  } catch {
    console.error('Usage: node treasury-reconcile.ts EVIDENCE.json APPROVAL.json JOURNAL.jsonl (after submit)');
    process.exitCode = 2;
  }
}
