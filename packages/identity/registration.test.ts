import assert from 'node:assert/strict';
import test from 'node:test';
import { registrationInput, inspectRegistration, registry } from './registration.ts';

const input = registrationInput('AGENT.eth', '167');
const blockHash = '0x' + '66'.repeat(32);
const uri = (name = 'agent.eth') => 'data:application/json;base64,' + Buffer.from(JSON.stringify({
  type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', services: [{name: 'ENS', endpoint: name}],
})).toString('base64');

function session(card: string, value: string | null, finalHash = blockHash) {
  return {
    initialBlockHash: blockHash, readCanonicalBlockHash: async () => finalHash,
    evidence: {chain_id: 1 as const, block: '27000000', universal_resolver: '0x123', managed_proxy: undefined,
      implementation: registry, universal_resolver_version: 'v1'},
    async readAgentURI(address: string, id: bigint) {
      assert.equal(address, registry); assert.equal(id, 167n);
      return card;
    },
    provider: {async getResolver(name: string, chain: number) {
      assert.equal(name, 'agent.eth'); assert.equal(chain, 1);
      return {resolver: registry, async getText(key: string) { assert.equal(key, input.key); return value; }};
    }},
  };
}

test('constructs the exact ENSIP-25 reference key and bounds the registry ID', () => {
  assert.equal(input.key, 'agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]');
  for (const id of ['01', '-1', 'a][b', (1n << 256n).toString()]) assert.throws(() => registrationInput('agent.eth', id));
});

test('both sides must agree at the pinned block; any non-empty text attests', async () => {
  for (const value of ['1', '0', ' ']) {
    const report = await inspectRegistration(session(uri(), value), input);
    assert.equal(report.status, 'verified');
    assert.equal(report.evidence.block_hash, blockHash);
  }
  assert.equal((await inspectRegistration(session(uri(), ''), input)).status, 'mismatch');
  assert.equal((await inspectRegistration(session(uri('other.eth'), '1'), input)).status, 'mismatch');
});

test('external metadata stays unknown; arbitrary URI and record contents stay out of output', async () => {
  const report = await inspectRegistration(session('https://private.example/secret', 'opaque secret'), input);
  assert.equal(report.status, 'unknown');
  assert.equal(report.registry_name_claim, 'unsupported_uri');
  assert.equal(report.ens_attestation, 'present');
  assert.doesNotMatch(JSON.stringify(report), /private|secret/);
});

test('malformed, oversized and unavailable registration files cannot verify', async () => {
  for (const card of ['data:application/json;base64,***', 'data:application/json;base64,' + 'a'.repeat(131073)]) {
    assert.equal((await inspectRegistration(session(card, '1'), input)).status, 'unknown');
  }
  const offline = {...session(uri(), '1'), readAgentURI: async () => { throw Error('private upstream'); }};
  assert.equal((await inspectRegistration(offline, input)).status, 'unknown');
});

test('a changing or unreadable block suppresses the entire observation', async () => {
  await assert.rejects(inspectRegistration(session(uri(), '1', '0x' + '77'.repeat(32)), input));
  const offline = {...session(uri(), '1'), readCanonicalBlockHash: async () => { throw Error('unavailable'); }};
  await assert.rejects(inspectRegistration(offline, input));
});

test('viem calls the mainnet registry and Universal Resolver at the selected height', async t => {
  const {connectMainnetEns} = await import('./mainnet.ts');
  const {decodeFunctionData, encodeAbiParameters, parseAbi} = await import('viem');
  const abi = parseAbi([
    'function tokenURI(uint256) view returns (string)',
    'function findResolver(bytes) view returns (address,bytes32,uint256)',
    'function resolve(bytes,bytes) view returns (bytes,address)',
    'function text(bytes32,string) view returns (string)',
  ]);
  const resolver = '0x1111111111111111111111111111111111111111';
  const universal = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://rpc.invalid/');
    const {id, method, params} = JSON.parse(String(init.body));
    calls.push(method);
    let result: unknown;
    switch (method) {
      case 'eth_chainId': result = '0x1'; break;
      case 'eth_getBlockByNumber':
        assert.equal(params[0], '0x123');
        result = {number:'0x123', hash:blockHash, transactions:[]}; break;
      case 'eth_getStorageAt':
        assert.equal(params[2], '0x123');
        result = '0x' + '00'.repeat(12) + '804bf0d289c8353a0bafdaaf9069ab14c92b2099'; break;
      case 'eth_call': {
        assert.equal(params[1], '0x123');
        const call = decodeFunctionData({abi, data:params[0].data});
        if (call.functionName === 'tokenURI') {
          assert.equal(params[0].to.toLowerCase(), registry.toLowerCase());
          assert.equal(call.args[0], 167n);
          result = encodeAbiParameters(abi[0].outputs, [uri()]);
        } else if (call.functionName === 'findResolver') {
          assert.equal(params[0].to.toLowerCase(), universal);
          result = encodeAbiParameters(abi[1].outputs, [resolver, ('0x' + '11'.repeat(32)) as `0x${string}`, 0n]);
        } else {
          assert.equal(call.functionName, 'resolve');
          assert.equal(params[0].to.toLowerCase(), universal);
          const text = decodeFunctionData({abi, data:call.args[1]});
          assert.equal(text.functionName, 'text');
          assert.equal(text.args[1], input.key);
          result = encodeAbiParameters(abi[2].outputs, [encodeAbiParameters(abi[3].outputs, ['yes']), resolver]);
        }
        break;
      }
      default: throw Error('Unexpected RPC method');
    }
    return Response.json({jsonrpc:'2.0', id, result});
  });
  const result = await inspectRegistration(await connectMainnetEns('https://rpc.invalid', 291n, true), input);
  assert.equal(result.status, 'verified');
  assert.equal(result.evidence.universal_resolver_version, 'v1');
  assert.deepEqual(calls, ['eth_chainId','eth_getBlockByNumber','eth_getStorageAt','eth_call','eth_call','eth_call','eth_getBlockByNumber']);
});
