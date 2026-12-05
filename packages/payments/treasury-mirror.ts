import { fields, readJsonFields } from './json-response.ts';
import { mainnetMirror } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import { blockTimeNs, route } from './treasury-decision.ts';
import type { Observation, ProviderFailure } from './treasury-decision.ts';
import { positiveTinybar } from './tinybar.ts';

const address = (entityId: string) => BigInt(entityId.split('.')[2]);
const evmAddress = (value: bigint) => '0x' + value.toString(16).padStart(40, '0');
const calldata = (selector: string, ...args: bigint[]) =>
  '0x' + selector + args.map(value => value.toString(16).padStart(64, '0')).join('');

class InvalidMirrorResponse extends Error {}

export async function readMainnetTreasuryQuote(
  amountIn: string,
  blockNumber?: number,
  read: MirrorNodeReader = fetch,
  timeoutMs = 8_000,
): Promise<Observation | ProviderFailure> {
  const quotes = await readMainnetTreasuryQuotes([amountIn], blockNumber, read, timeoutMs);
  return typeof quotes === 'string' ? quotes : quotes[0];
}

export async function readMainnetTreasuryQuotes(
  amountsIn: readonly string[],
  blockNumber?: number,
  read: MirrorNodeReader = fetch,
  timeoutMs = 8_000,
): Promise<Observation[] | ProviderFailure> {
  if (amountsIn.length < 1 || amountsIn.length > 4 || !amountsIn.every(positiveTinybar) ||
      new Set(amountsIn).size !== amountsIn.length) return 'provider_inconsistent';
  const inputs = amountsIn.map(amount => BigInt(amount));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<ProviderFailure>(resolve => {
    timer = setTimeout(() => {
      resolve('provider_timeout');
      controller.abort();
    }, timeoutMs);
  });

  async function json(path: string, payload?: object) {
    const url = mainnetMirror + path;
    const request = new Request(url, {
      method: payload ? 'POST' : 'GET',
      headers: payload ? { 'Content-Type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    const response = await read(request);
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Public Mirror request failed.');
    }
    const result = await readJsonFields(response, 16 * 1024);
    if (!result) throw new InvalidMirrorResponse();
    return result;
  }

  async function pinnedQuotes(): Promise<Observation[]> {
    const response = blockNumber === undefined
      ? await json('/api/v1/blocks?limit=1&order=desc')
      : await json('/api/v1/blocks/' + blockNumber);
    const blockList = response.get('blocks');
    const block = blockNumber === undefined
      ? (blockList?.type === 'array' && blockList.children?.length === 1 ? fields(blockList.children[0]) : null)
      : response;
    const number = block?.get('number')?.value;
    const hash = block?.get('hash')?.value;
    const timestamp = fields(block?.get('timestamp'))?.get('to')?.value;
    if (!Number.isSafeInteger(number) || number < 1 || (blockNumber !== undefined && number !== blockNumber) ||
        typeof hash !== 'string' || !/^0x[0-9a-f]{96}$/.test(hash) || blockTimeNs(timestamp) === null) {
      throw new InvalidMirrorResponse();
    }

    async function view(to: string, data: string, wordCount: number) {
      const response = await json('/api/v1/contracts/call', { to, data, block: '0x' + number.toString(16), estimate: false });
      const result = response.get('result')?.value;
      if (typeof result !== 'string' || !new RegExp(`^0x[0-9a-f]{${64 * wordCount}}$`, 'i').test(result)) {
        throw new InvalidMirrorResponse();
      }
      return result.slice(2).match(/.{64}/g)!.map(word => BigInt('0x' + word));
    }

    const [whbar, usdc] = route.token_path.map(address);
    // getPair, token0, token1, getReserves and getAmountsOut are view methods.
    const [[pair], [token0], [token1], [reserve0, reserve1, lastUpdate], quotes] =
      await Promise.all([
        view(evmAddress(address(route.factory)), calldata('e6a43905', whbar, usdc), 1),
        view(route.pool, calldata('0dfe1681'), 1),
        view(route.pool, calldata('d21220a7'), 1),
        view(route.pool, calldata('0902f1ac'), 3),
        Promise.all(inputs.map(input =>
          view(evmAddress(address(route.router)), calldata('d06ca61f', input, 64n, 2n, whbar, usdc), 4))),
      ]);
    if (pair !== BigInt(route.pool) || token0 !== usdc || token1 !== whbar ||
        reserve0 >= (1n << 112n) || reserve1 >= (1n << 112n) || lastUpdate >= (1n << 32n)) {
      throw new InvalidMirrorResponse();
    }
    return quotes.map(([offset, length, quotedIn, quotedOut], index) => {
      if (offset !== 32n || length !== 2n || quotedIn !== inputs[index] || quotedOut >= (1n << 112n)) {
        throw new InvalidMirrorResponse();
      }
      return {
        block_number: number,
        block_hash: hash,
        block_timestamp: timestamp,
        whbar_reserve_tinybar: reserve1.toString(),
        usdc_reserve_atomic: reserve0.toString(),
        quoted_in_tinybar: quotedIn.toString(),
        quoted_out_usdc_atomic: quotedOut.toString(),
      };
    });
  }

  try {
    return await Promise.race([pinnedQuotes(), timeout]);
  } catch (error) {
    return error instanceof InvalidMirrorResponse ? 'provider_inconsistent' : 'provider_unavailable';
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}
