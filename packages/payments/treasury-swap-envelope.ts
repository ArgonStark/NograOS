import { route } from './treasury-decision.ts';

type Sdk = Pick<typeof import('@hiero-ledger/sdk'),
  'AccountId' | 'ContractExecuteTransaction' | 'ContractId' | 'Hbar' | 'Timestamp' | 'TransactionId'>;

// Verified against the official Mainnet address book and the locked Hiero SDK.
// https://docs.hedera.com/operators/consensus-node
export const treasuryMainnetNodes = Object.freeze(['0.0.3', '0.0.4', '0.0.7'] as const);
export const SWAP_GAS = 300_000;

type Terms = {
  minimum_out_usdc_atomic: string;
  recipient_evm: string;
  deadline_unix_s: number;
  payer_account: string;
  amount_in_tinybar: string;
  maximum_network_fee_tinybar: string;
};

const word = (value: bigint | string) => BigInt(value).toString(16).padStart(64, '0');

export function swapCalldata(terms: Pick<Terms, 'minimum_out_usdc_atomic' | 'recipient_evm' | 'deadline_unix_s'>) {
  return '7ff36ab5' + [
    terms.minimum_out_usdc_atomic, 0x80n, terms.recipient_evm, BigInt(terms.deadline_unix_s), 2n,
    ...route.token_path.map(id => id.split('.')[2]),
  ].map(word).join('');
}

export function buildTreasurySwapEnvelope(sdk: Sdk, terms: Terms, approvalSha256: string, validStartMs: number) {
  const calldata = swapCalldata(terms);
  const transactionId = sdk.TransactionId.withValidStart(sdk.AccountId.fromString(terms.payer_account),
    sdk.Timestamp.fromDate(new Date(validStartMs)));
  const memo = 'NograOS treasury ' + approvalSha256.slice(0, 16);
  const tx = new sdk.ContractExecuteTransaction()
    .setContractId(sdk.ContractId.fromString(route.router))
    .setGas(SWAP_GAS)
    .setPayableAmount(sdk.Hbar.fromTinybars(terms.amount_in_tinybar))
    .setFunctionParameters(Buffer.from(calldata, 'hex'))
    .setMaxTransactionFee(sdk.Hbar.fromTinybars(terms.maximum_network_fee_tinybar))
    .setTransactionId(transactionId)
    .setTransactionMemo(memo)
    .setNodeAccountIds(treasuryMainnetNodes.map(id => sdk.AccountId.fromString(id)))
    .freeze();
  return { tx, prepared: {
    transaction_id: transactionId.toString(), memo, calldata, contract: route.router, gas: SWAP_GAS,
    payable_tinybar: terms.amount_in_tinybar, max_fee_tinybar: terms.maximum_network_fee_tinybar,
    minimum_out_usdc_atomic: terms.minimum_out_usdc_atomic, deadline_unix_s: terms.deadline_unix_s,
  } };
}
