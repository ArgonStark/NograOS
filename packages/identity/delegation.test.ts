import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, encodeFunctionData, keccak256, parseAbi, toHex, type Address, type Hex } from 'viem';
import { normalize, packetToBytes } from 'viem/ens';

// Subset of the pinned Mainnet PermissionedResolverImpl ABI linked in delegation.md.
const abi = parseAbi([
  'function grantSetterRoles(bytes setter, address account) returns (bool)',
  'function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)',
  'function setText(bytes name, string key, string value)',
]);

const textRole = 1n << 4n;
const endpointKey = 'agent-endpoint[a2a]';
const contextKey = 'agent-context';
const endpoint = 'https://worker.example.com/a2a';
const admin = '0x1111111111111111111111111111111111111111';
const service = '0x2222222222222222222222222222222222222222';
const resourceForKey = (key: string) => BigInt(keccak256(toHex(key)));

// Models only the key-scoped policy used here. The admin stands in for a
// resolver ROLE_SET_TEXT_ADMIN holder. The service starts with no other grants.
function localResolver() {
  const grants = new Map<string, bigint>();
  const records = new Map<string, string>();
  return {
    records,
    apply(caller: Address, data: Hex) {
      const call = decodeFunctionData({ abi, data });
      switch (call.functionName) {
        case 'grantSetterRoles': {
          assert.equal(caller, admin, 'ROLE_SET_TEXT_ADMIN required');
          const [setter, account] = call.args;
          const decoded = decodeFunctionData({ abi, data: setter });
          assert.equal(decoded.functionName, 'setText');
          const resource = resourceForKey(decoded.args[1]);
          const id = `${account}:${resource}`;
          grants.set(id, (grants.get(id) ?? 0n) | textRole);
          break;
        }
        case 'revokeRoles': {
          assert.equal(caller, admin, 'ROLE_SET_TEXT_ADMIN required');
          const [resource, bitmap, account] = call.args;
          const id = `${account}:${resource}`;
          grants.set(id, (grants.get(id) ?? 0n) & ~bitmap);
          break;
        }
        case 'setText': {
          const [name, key, value] = call.args;
          const bitmap = grants.get(`${caller}:${resourceForKey(key)}`) ?? 0n;
          if ((bitmap & textRole) === 0n) throw new Error('ROLE_SET_TEXT required for this key');
          records.set(`${name}:${key}`, value);
          break;
        }
      }
    },
  };
}

test('ENSv2 resolver fixture grants and revokes an A2A key across names on one resolver', () => {
  const chainId = Number(process.env.ENS_DELEGATION_CHAIN_ID ?? '1');
  const parent = normalize(process.env.ENS_DELEGATION_PARENT ?? 'example.eth');
  const name = normalize(process.env.ENS_DELEGATION_NAME ?? `worker.${parent}`);
  assert.equal(chainId, 1, 'This fixture uses the Ethereum mainnet deployment ABI');
  assert.equal(name.split('.').slice(1).join('.'), parent, 'Name must be a direct child of parent');

  const target = toHex(packetToBytes(name));
  const siblingLabel = name === `other.${parent}` ? 'spare' : 'other';
  const sibling = toHex(packetToBytes(`${siblingLabel}.${parent}`));
  const setText = (dnsName: Hex, key: string, value: string) => encodeFunctionData({
    abi, functionName: 'setText', args: [dnsName, key, value],
  });
  const grant = encodeFunctionData({
    abi, functionName: 'grantSetterRoles', args: [setText(target, endpointKey, ''), service],
  });
  const revoke = encodeFunctionData({
    abi, functionName: 'revokeRoles', args: [resourceForKey(endpointKey), textRole, service],
  });

  const dedicated = localResolver();
  const separate = localResolver();
  const changeEndpoint = setText(target, endpointKey, endpoint);
  assert.throws(() => dedicated.apply(service, changeEndpoint), /ROLE_SET_TEXT required/);
  assert.throws(() => dedicated.apply(service, grant), /ROLE_SET_TEXT_ADMIN required/);
  dedicated.apply(admin, grant);

  dedicated.apply(service, changeEndpoint);
  assert.equal(dedicated.records.get(`${target}:${endpointKey}`), endpoint);
  assert.throws(() => dedicated.apply(service, setText(target, contextKey, 'replacement')), /ROLE_SET_TEXT required/);

  const changeSibling = setText(sibling, endpointKey, endpoint);
  assert.throws(() => separate.apply(service, changeSibling), /ROLE_SET_TEXT required/);
  dedicated.apply(service, changeSibling); // Counterfactual where the sibling shares the instance.
  assert.equal(dedicated.records.get(`${sibling}:${endpointKey}`), endpoint);

  assert.throws(() => dedicated.apply(service, revoke), /ROLE_SET_TEXT_ADMIN required/);
  dedicated.apply(admin, revoke);
  assert.throws(() => dedicated.apply(service, setText(target, endpointKey, 'https://replacement.example/a2a')), /ROLE_SET_TEXT required/);
  assert.equal(dedicated.records.get(`${target}:${endpointKey}`), endpoint);
});
