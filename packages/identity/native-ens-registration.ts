import { getAddress, isAddress, parseAbi, zeroAddress, type Address } from 'viem';
import { ethRegistryV2 } from './mainnet.ts';
import {
  CHAIN_ID, NativeEnsSetupError, pinNativeEnsBlock, recheckNativeEnsBlock, setupName, type NativeEnsReadClient,
} from './native-ens-setup.ts';

export const ETH_REGISTRAR = '0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81';
export const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const YEAR_SECONDS = 31_536_000n;
const UINT64_MAX = (1n << 64n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;
const REGISTRAR_ABI = parseAbi([
  'function ETH_REGISTRY() view returns (address)',
  'function isAvailable(string label) view returns (bool)',
  'function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)',
  'function MIN_COMMITMENT_AGE() view returns (uint64)',
  'function MAX_COMMITMENT_AGE() view returns (uint64)',
  'function MIN_REGISTER_DURATION() view returns (uint64)',
]);
const TOKEN_ABI = parseAbi(['function decimals() view returns (uint8)']);

export type RegistrationCode = 'invalid_request' | 'invalid_name' | 'invalid_owner' | 'invalid_term'
  | 'wrong_network' | 'rpc_unavailable' | 'stale_observation' | 'block_moved'
  | 'registrar_unverified' | 'price_unavailable';

class RegistrationError extends Error {
  readonly code: RegistrationCode;
  constructor(code: RegistrationCode) { super(code); this.code = code; }
}

function isUint(value: unknown, maximum: bigint): value is bigint {
  return typeof value === 'bigint' && value >= 0n && value <= maximum;
}

function validateInput(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).sort().join(',') !== 'name,owner,years') throw new RegistrationError('invalid_request');
  const { name, owner, years } = input as Record<string, unknown>;
  if (typeof name !== 'string' || Buffer.byteLength(name, 'utf8') > 255) throw new RegistrationError('invalid_name');
  const target = setupName(name, CHAIN_ID);
  if (target.depth !== 2 || Array.from(target.label).length < 3) throw new RegistrationError('invalid_name');
  if (typeof owner !== 'string' || !isAddress(owner) || getAddress(owner) === zeroAddress) {
    throw new RegistrationError('invalid_owner');
  }
  if (typeof years !== 'number' || !Number.isInteger(years) || years < 1 || years > 10) {
    throw new RegistrationError('invalid_term');
  }
  return { ...target, owner: getAddress(owner), duration: BigInt(years) * YEAR_SECONDS };
}

async function readRegistration(client: NativeEnsReadClient, input: unknown, now: bigint) {
  const target = validateInput(input);
  const { block, limit } = await pinNativeEnsBlock(client, { now });
  const call = (address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args, blockNumber: block.number });
  const registrar = (name: string, args?: unknown[]) => call(ETH_REGISTRAR, REGISTRAR_ABI, name, args);
  const code = await client.getCode({ address: ETH_REGISTRAR, blockNumber: block.number });
  if (typeof code !== 'string' || !/^0x(?:[a-f0-9]{2})+$/i.test(code)) {
    throw new RegistrationError('registrar_unverified');
  }
  // Group the price and token metadata with the registrar reads at the same block.
  const quoted = Promise.all([
    registrar('getRegisterPrice', [target.label, target.duration, USDC]),
    call(USDC, TOKEN_ABI, 'decimals'),
  ]).catch(() => null);
  const [registry, available, minimumAge, maximumAge, minimumDuration, terms] = await Promise.all([
    registrar('ETH_REGISTRY'), registrar('isAvailable', [target.label]),
    registrar('MIN_COMMITMENT_AGE'), registrar('MAX_COMMITMENT_AGE'), registrar('MIN_REGISTER_DURATION'), quoted,
  ]);
  if (typeof registry !== 'string' || registry.toLowerCase() !== ethRegistryV2 ||
      typeof available !== 'boolean' || !isUint(minimumAge, UINT64_MAX) || !isUint(maximumAge, UINT64_MAX) ||
      minimumAge === 0n || maximumAge <= minimumAge || !isUint(minimumDuration, UINT64_MAX) || minimumDuration === 0n) {
    throw new RegistrationError('registrar_unverified');
  }
  if (target.duration < minimumDuration) throw new RegistrationError('invalid_term');
  let price = null;
  if (available) {
    const [amount, decimals] = terms ?? [];
    if (decimals !== 6 || !Array.isArray(amount) || amount.length !== 2 ||
        !isUint(amount[0], UINT256_MAX) || !isUint(amount[1], UINT256_MAX) ||
        amount[0] + amount[1] > UINT256_MAX) throw new RegistrationError('price_unavailable');
    price = { base: amount[0].toString(), premium: amount[1].toString(), total: (amount[0] + amount[1]).toString() };
  }
  await recheckNativeEnsBlock(client, block);
  return {
    name: target.name, owner: target.owner, state: available ? 'available' : 'unavailable',
    chain_id: CHAIN_ID, registrar: ETH_REGISTRAR, payment_token: USDC,
    payment_decimals: 6, duration_seconds: target.duration.toString(), price,
    block: block.number.toString(), block_hash: block.hash, valid_until_unix_s: (block.timestamp + limit).toString(),
    minimum_commitment_age_seconds: minimumAge.toString(), maximum_commitment_age_seconds: maximumAge.toString(),
  };
}

export async function registrationPreflight(client: NativeEnsReadClient, input: unknown, now: bigint) {
  try { return await readRegistration(client, input, now); }
  catch (error) {
    if (error instanceof RegistrationError) return { error: error.code };
    if (error instanceof NativeEnsSetupError) {
      if (error.code === 'invalid_name' || error.code === 'wrong_extension') return { error: 'invalid_name' };
      if (error.code === 'wrong_network' || error.code === 'stale_observation' || error.code === 'block_moved') {
        return { error: error.code };
      }
    }
    return { error: 'rpc_unavailable' };
  }
}
