import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { decodeFunctionData, encodeAbiParameters, parseAbi, zeroAddress } from 'viem';
import { fixtureName, fixtureRecords, fixtureResolver } from './fixture.ts';
import { resolveAgentIdentity } from './index.ts';
import { connectMainnetEns } from './mainnet.ts';

const rpc = 'https://rpc.example.test/private-path';
const proxy = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
const managedProxy = '0xcffd2ae680cd110d28739a70922636b5937b022b';
const node = `0x${'11'.repeat(32)}` as const;
const dnsName = '0x06776f726b6572076578616d706c650365746800';
const abi = parseAbi([
  'function findResolver(bytes name) view returns (address, bytes32, uint256)',
  'function resolve(bytes name, bytes data) view returns (bytes, address)',
  'function text(bytes32 node, string key) view returns (string)',
]);

function mockRpc(t: TestContext, chainId = '0x1', resolver: `0x${string}` = fixtureResolver, managed = false) {
  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, rpc);
    const { id, method, params } = JSON.parse(String(init.body));
    methods.push(method);
    let result: string;
    switch (method) {
      case 'eth_chainId': result = chainId; break;
      case 'eth_blockNumber': result = '0x123'; break;
      case 'eth_getStorageAt': {
        const address = params[0].toLowerCase();
        assert.ok(address === proxy || (managed && address === managedProxy));
        assert.equal(params[1], '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc');
        assert.equal(params[2], '0x123');
        if (address === managedProxy) result = '0x00000000000000000000000006fdd07f007adac667177b46ab2eb9a75132cfd5';
        else if (managed) result = `0x000000000000000000000000${managedProxy.slice(2)}`;
        else result = '0x000000000000000000000000804bf0d289c8353a0bafdaaf9069ab14c92b2099';
        break;
      }
      case 'eth_call': {
        assert.equal(params[0].to.toLowerCase(), proxy);
        assert.equal(params[1], '0x123');
        const call = decodeFunctionData({ abi, data: params[0].data });
        assert.equal(call.args[0], dnsName);
        if (call.functionName === 'findResolver') {
          result = encodeAbiParameters(abi[0].outputs, [resolver, node, 0n]);
          break;
        }
        assert.equal(call.functionName, 'resolve');
        const text = decodeFunctionData({ abi, data: call.args[1] });
        assert.equal(text.functionName, 'text');
        assert.equal(text.args[0], node);
        assert.ok(Object.hasOwn(fixtureRecords, text.args[1]));
        const value = fixtureRecords[text.args[1] as keyof typeof fixtureRecords];
        result = encodeAbiParameters(abi[1].outputs, [encodeAbiParameters(abi[2].outputs, [value]), resolver]);
        break;
      }
      default: throw new Error(`Unexpected RPC method ${method}`);
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return methods;
}

test('reads text through the official resolver at a single verified mainnet block', async (t) => {
  const methods = mockRpc(t);
  const { provider, evidence } = await connectMainnetEns(rpc);
  assert.equal(evidence.chain_id, 1);
  assert.equal(evidence.block, '291');
  assert.equal(evidence.universal_resolver_version, 'v1');
  const identity = await resolveAgentIdentity(provider, fixtureName, 1);
  assert.equal(identity.resolver, fixtureResolver);
  assert.equal(identity.agent_context, fixtureRecords['agent-context']);
  assert.equal(identity.endpoint, fixtureRecords['agent-endpoint[a2a]']);
  assert.deepEqual(methods, ['eth_chainId', 'eth_blockNumber', 'eth_getStorageAt', 'eth_call', 'eth_call', 'eth_call']);
});

test('rejects a wrong chain before querying ENS', async (t) => {
  const methods = mockRpc(t, '0xaa36a7');
  await assert.rejects(connectMainnetEns(rpc), { code: 'rpc_failure', message: /chain ID 1/ });
  assert.deepEqual(methods, ['eth_chainId']);
});

test('honors an explicit block and a zero resolver without reading records', async (t) => {
  const methods = mockRpc(t, '0x1', zeroAddress);
  const { provider } = await connectMainnetEns(rpc, 291n);
  await assert.rejects(resolveAgentIdentity(provider, fixtureName, 1), { code: 'missing_name' });
  assert.deepEqual(methods, ['eth_chainId', 'eth_getStorageAt', 'eth_call']);
});

test('identifies the implementation behind the documented managed proxy', async (t) => {
  const methods = mockRpc(t, '0x1', fixtureResolver, true);
  const { evidence } = await connectMainnetEns(rpc, 291n);
  assert.equal(evidence.managed_proxy?.toLowerCase(), managedProxy);
  assert.equal(evidence.universal_resolver_version, 'v2');
  assert.deepEqual(methods, ['eth_chainId', 'eth_getStorageAt', 'eth_getStorageAt']);
});
