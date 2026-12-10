import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Abi } from 'viem';
import { BlockchainService, ENS_V2_CONTRACTS } from '../src/services/blockchain';
import { namehash } from '../src/utils/ens';

// Resolver lookups go through the UniversalResolver proxy's findResolver on
// every network. The proxy is also where the live v2 registries are discovered
// (ROOT_REGISTRY()); if that ever reverts, the configured registries are used
// and the revert is not re-asked until the cache TTL ends.

const { universalResolver: UR, rootRegistry: ROOT, ethRegistry: ETH } = ENS_V2_CONTRACTS.mainnet;
const VIA_UR = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
// The calls the service makes against these contracts, as the contracts' own
// ABI (ensjs-abi snippets) rather than the service's former private copies.
const ABI = parseAbi([
  'function ROOT_REGISTRY() view returns (address)',
  'function getSubregistry(string label) view returns (address)',
  'function findResolver(bytes name) view returns (address, bytes32, uint256)',
  'function supportsInterface(bytes4 id) view returns (bool)',
]) as Abi;

function stubChain(rootRegistryReverts: boolean) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { id, params: [{ to, data }] } = JSON.parse(String(init?.body));
    const { functionName } = decodeFunctionData({ abi: ABI, data });
    const target = to.toLowerCase() === UR.toLowerCase() ? 'UR' : to.toLowerCase() === ROOT ? 'root' : to.toLowerCase() === ETH ? 'eth' : to;
    calls.push(`${target}.${functionName}`);
    if (target === 'UR' && functionName === 'ROOT_REGISTRY' && rootRegistryReverts) {
      return Response.json({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: '0x' } });
    }
    const results: Record<string, unknown> = {
      ROOT_REGISTRY: ROOT,
      getSubregistry: target === 'root' ? ETH : ZERO,
      findResolver: [VIA_UR, namehash('foo.eth'), 0n],
      supportsInterface: false, // VIA_UR is not a composite resolver
    };
    return Response.json({ jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: ABI, functionName, result: results[functionName] } as never) });
  }));
  return calls;
}

const newService = () => new BlockchainService({ MAINNET_RPC_URL: 'https://mainnet.test.rpc', SEPOLIA_RPC_URL: 'https://sepolia.test.rpc' });

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('UniversalResolver proxy', () => {
  it('answers resolver lookups with findResolver', async () => {
    const calls = stubChain(false);
    const svc = newService();

    expect(await svc.getResolverV2('mainnet', 'foo.eth')).toBe(VIA_UR);
    expect(calls).toEqual(['UR.findResolver', `${VIA_UR}.supportsInterface`]);
  });

  it('discovers the live v2 registries through ROOT_REGISTRY()', async () => {
    stubChain(false);
    const registries = await newService().getV2Registries('mainnet');
    expect({ root: registries?.root.toLowerCase(), eth: registries?.eth.toLowerCase() }).toEqual({ root: ROOT, eth: ETH });
  });

  it('uses the configured registries when ROOT_REGISTRY() reverts, and asks once per TTL', async () => {
    const calls = stubChain(true);
    const svc = newService();

    expect(await svc.getV2Registries('mainnet')).toEqual({ root: ROOT, eth: ETH });
    expect(await svc.getV2Registries('mainnet')).toEqual({ root: ROOT, eth: ETH });
    // One probe: the revert is the answer, not retried on the fallbacks or re-asked.
    expect(calls.filter((c) => c === 'UR.ROOT_REGISTRY')).toHaveLength(1);
  });
});
