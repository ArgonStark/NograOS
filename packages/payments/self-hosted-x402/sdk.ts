import { x402Facilitator } from '@x402/core/facilitator';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  createHederaClient, createHederaPreflightTransfer, createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature, HBAR_ASSET_ID, HEDERA_MAINNET_CAIP2, PrivateKey,
} from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/facilitator';
import { timingSafeEqual, type KeyObject } from 'node:crypto';

export const NETWORK = HEDERA_MAINNET_CAIP2;
export const ASSET = HBAR_ASSET_ID;

type BaseSigner = ConstructorParameters<typeof ExactHederaScheme>[0];
type Submit = BaseSigner['signAndSubmitTransaction'];
type GuardedSubmit = (bytes: string, payer: string, network: string, beginSubmission: () => void) => ReturnType<Submit>;

export function officialHederaSdk(feePayer: string, signer: Pick<BaseSigner, 'verifyPayerSignature' | 'preflightTransfer'>,
                                  submit?: GuardedSubmit) {
  function scheme(signAndSubmitTransaction: Submit) {
    return new x402Facilitator().register(NETWORK, new ExactHederaScheme({
      getAddresses: () => [feePayer], ...signer, signAndSubmitTransaction,
    }, { aliasPolicy: 'reject' }));
  }
  const verifyOnly = scheme(async () => { throw new Error('Verification cannot sign'); });
  return {
    feePayer,
    getSupported: () => verifyOnly.getSupported(),
    canSettle: submit !== undefined,
    verify: (payment: PaymentPayload, requirements: PaymentRequirements) => verifyOnly.verify(payment, requirements),
    async settle(payment: PaymentPayload, requirements: PaymentRequirements, stillAuthorized: () => boolean,
                 markSubmission: () => void) {
      let callbackEntered = false;
      let submissionStarted = false;
      if (!submit) throw new Error('Settlement signer disabled');
      return scheme(async (bytes, sponsor, network) => {
        if (callbackEntered || network !== NETWORK || sponsor !== feePayer || bytes !== payment.payload.transaction || !stillAuthorized()) {
          throw new Error('Settlement authority unavailable');
        }
        callbackEntered = true;
        return submit(bytes, sponsor, network, () => {
          if (submissionStarted || !stillAuthorized()) throw new Error('Settlement authority expired');
          markSubmission();
          submissionStarted = true;
        });
      }).settle(payment, requirements);
    },
  };
}

function accountKeyBytes(key: KeyObject | null) {
  if (!key || key.type !== 'public') return null;
  if (key.asymmetricKeyType === 'ed25519') return Buffer.from(key.export({ format: 'jwk' }).x!, 'base64url');
  if (key.asymmetricKeyDetails?.namedCurve !== 'secp256k1') return null;
  const { x, y } = key.export({ format: 'jwk' });
  const compressedPrefix = Buffer.from(y!, 'base64url').at(-1)! % 2 + 2;
  return Buffer.concat([Buffer.from([compressedPrefix]), Buffer.from(x!, 'base64url')]);
}

export function configuredSigner(feePayer: string, readSponsor: () => Promise<KeyObject | null>, keyText?: string) {
  const verification = { verifyPayerSignature: createHederaVerifyPayerSignature(),
    preflightTransfer: createHederaPreflightTransfer() };
  if (!keyText) return officialHederaSdk(feePayer, verification);
  const key = PrivateKey.fromString(keyText);
  const sponsorPublicKey = Buffer.from(key.publicKey.toBytesRaw());
  const submit = createHederaSignAndSubmitTransaction(network => {
    if (network !== NETWORK) throw new Error('Invalid sponsor network');
    return createHederaClient(NETWORK);
  }, key);
  return officialHederaSdk(feePayer, verification, async (bytes, sponsor, network, beginSubmission) => {
    const sponsorBytes = accountKeyBytes(await readSponsor());
    if (!sponsorBytes || sponsorBytes.length !== sponsorPublicKey.length || !timingSafeEqual(sponsorBytes, sponsorPublicKey)) {
      throw new Error('Sponsor key does not match the pinned account');
    }
    // The pinned SDK owns signing, broadcast and waiting for consensus. Once
    // its helper is entered, transport failure cannot prove non-submission.
    beginSubmission();
    return submit(bytes, sponsor, network);
  });
}
