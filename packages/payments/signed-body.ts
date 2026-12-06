import { verify as verifySignature } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { PublicKey } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import type { Facilitator, Requirements } from './adapter.ts';
import type { HederaPaymentNetwork } from './mirror.ts';

export type AccountKeyResolver = (accountId: string, network: HederaPaymentNetwork) => Promise<KeyObject | null>;
type HostedVerify = (jsonBody: string) => Promise<unknown>;
const maxInt64 = 9_223_372_036_854_775_807n;

function equalBytes(a: Uint8Array, b: Uint8Array) {
  return Buffer.from(a).equals(b);
}

function accountId(account?: proto.IAccountID | null) {
  if (account?.accountNum == null || account.alias != null) return null;
  const [shard, realm, number] = [account.shardNum ?? 0, account.realmNum ?? 0, account.accountNum]
    .map(value => BigInt(value.toString()));
  if (shard < 0n || realm < 0n || number <= 0n) return null;
  return `${shard}.${realm}.${number}`;
}

function inspectBody(bytes: Uint8Array, requirements: Requirements) {
  const body = proto.TransactionBody.decode(bytes);
  if (!equalBytes(bytes, proto.TransactionBody.encode(body).finish())) return null;
  // Limit acceptance to a plain CryptoTransfer. A different oneof operation,
  // batch semantics or newer options must never hide inside the signed body.
  const allowedFields = new Set([
    'transactionID', 'nodeAccountID', 'transactionFee', 'transactionValidDuration',
    'generateRecord', 'memo', 'cryptoTransfer', 'maxCustomFees', 'highVolume',
  ]);
  if (Object.keys(body).some(field => !allowedFields.has(field)) || body.highVolume ||
      body.maxCustomFees.length || body.memo !== requirements.extra.orderId) return null;

  const id = body.transactionID;
  const start = id?.transactionValidStart;
  const feePayer = accountId(id?.accountID);
  const node = accountId(body.nodeAccountID);
  const duration = BigInt(body.transactionValidDuration?.seconds?.toString() ?? '0');
  if (!id || id.scheduled || id.nonce || !node || feePayer !== requirements.extra.feePayer ||
      duration < 1n || duration > BigInt(requirements.maxTimeoutSeconds) ||
      !start?.seconds || BigInt(start.seconds.toString()) <= 0n ||
      !Number.isInteger(start.nanos ?? 0) || (start.nanos ?? 0) < 0 || (start.nanos ?? 0) >= 1e9) return null;

  const transfer = body.cryptoTransfer;
  const entries = transfer?.transfers?.accountAmounts;
  if (!entries || entries.length !== 2 || transfer?.tokenTransfers?.length) return null;
  const amount = BigInt(requirements.amount);
  const credit = entries.find(entry => accountId(entry.accountID) === requirements.payTo);
  const debit = entries.find(entry => BigInt(entry.amount?.toString() ?? '0') < 0n);
  const buyer = accountId(debit?.accountID);
  if (credit?.amount?.toString() !== requirements.amount || debit?.amount?.toString() !== String(-amount) ||
      !buyer || buyer === feePayer || buyer === requirements.payTo ||
      entries.some(entry => entry.isApproval ||
        Object.keys(entry).some(field => !['accountID', 'amount', 'isApproval'].includes(field)))) return null;

  return {
    node, buyer, transactionId: `${feePayer}@${start.seconds}.${String(start.nanos ?? 0).padStart(9, '0')}`,
    comparable: proto.TransactionBody.encode({ ...body, nodeAccountID: undefined }).finish(),
  };
}

function inspectTransaction(
  transaction: proto.ITransaction, requirements: Requirements,
) {
  if (Object.keys(transaction).some(field => field !== 'signedTransactionBytes') ||
      !transaction.signedTransactionBytes?.length) return null;
  const signed = proto.SignedTransaction.decode(transaction.signedTransactionBytes);
  if (!equalBytes(transaction.signedTransactionBytes, proto.SignedTransaction.encode(signed).finish())) return null;
  const pairs = signed.sigMap?.sigPair;
  if (pairs?.length !== 1) return null;
  const pair = pairs[0];
  const algorithm = pair.ed25519 != null ? 'ed25519' : 'ECDSASecp256k1';
  const signature = pair[algorithm];
  const prefix = pair.pubKeyPrefix;
  if (signature?.length !== 64 || prefix?.length !== (algorithm === 'ed25519' ? 32 : 33) ||
      Object.keys(pair).some(key => key !== 'pubKeyPrefix' && key !== algorithm)) return null;
  const body = inspectBody(signed.bodyBytes, requirements);
  return body && { ...body, bytes: signed.bodyBytes, signature, publicKey: prefix, algorithm };
}

type Candidate = NonNullable<ReturnType<typeof inspectTransaction>>;

function matchesBuyerKey(key: KeyObject, candidates: Candidate[]) {
  if (key.type !== 'public') return false;
  if (key.asymmetricKeyType === 'ed25519') {
    const expected = Buffer.from(key.export({ format: 'jwk' }).x!, 'base64url');
    return candidates.every(c => c.algorithm === 'ed25519' && equalBytes(c.publicKey, expected) &&
      verifySignature(null, c.bytes, key, c.signature));
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'secp256k1') return false;
  const sdkKey = PublicKey.fromBytesECDSA(key.export({ type: 'spki', format: 'der' }));
  const expected = sdkKey.toBytesRaw();
  // The Hiero SDK verifies the compact signature over Keccak-256 of each original body.
  return candidates.every(c => c.algorithm === 'ECDSASecp256k1' && equalBytes(c.publicKey, expected) &&
    sdkKey.verify(c.bytes, c.signature));
}

export function createSignedBodyVerifier(
  resolveKey: AccountKeyResolver, verifyHosted: HostedVerify, network: HederaPaymentNetwork = 'hedera:mainnet',
): Facilitator['verify'] {
  return async (payment, requirements) => {
    if (requirements.network !== network || requirements.scheme !== 'exact' ||
        requirements.asset !== '0.0.0' || !/^[1-9]\d{0,18}$/.test(requirements.amount) ||
        BigInt(requirements.amount) > maxInt64) return null;
    const payload = payment.payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload) ||
        !('transaction' in payload) || typeof payload.transaction !== 'string' ||
        Object.keys(payload).length !== 1 || payload.transaction.length > 65_536) return null;

    // Retain the exact envelope that produced the local proof for hosted verify
    // and prevent the adapter's later settle from seeing swapped wire bytes.
    Object.freeze(payload);
    Object.freeze(payment);
    const jsonBody = JSON.stringify({ x402Version: 2, paymentPayload: payment, paymentRequirements: requirements });
    let candidates: Candidate[];
    try {
      const bytes = Buffer.from(payload.transaction, 'base64');
      if (!bytes.length || bytes.toString('base64') !== payload.transaction) return null;
      const list = proto.TransactionList.decode(bytes);
      if (!list.transactionList.length || !equalBytes(bytes, proto.TransactionList.encode(list).finish())) return null;
      candidates = [];
      for (const transaction of list.transactionList) {
        const candidate = inspectTransaction(transaction, requirements);
        if (!candidate) return null;
        candidates.push(candidate);
      }
    } catch {
      return null;
    }

    const first = candidates[0];
    if (new Set(candidates.map(candidate => candidate.node)).size !== candidates.length ||
        candidates.some(candidate => !equalBytes(first.comparable, candidate.comparable))) return null;

    // The buyer is the debit account, independent of the fee payer in the ID.
    const key = await resolveKey(first.buyer, requirements.network);
    if (!key || !matchesBuyerKey(key, candidates)) return null;

    const hosted = await verifyHosted(jsonBody);
    if (typeof hosted !== 'object' || hosted === null ||
        !('isValid' in hosted) || hosted.isValid !== true ||
        !('payer' in hosted) || hosted.payer !== first.buyer) return null;
    return { signedOrderId: requirements.extra.orderId, transactionId: first.transactionId };
  };
}
