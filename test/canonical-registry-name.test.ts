import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ContractFunctionZeroDataError } from 'viem';
import { BlockchainService } from '../src/services/blockchain';
import { UpstreamError } from '../src/services/errors';

// BlockchainService.findCanonicalRegistryName: a registry's name is the
// two-way getParent()/getSubregistry() walk up to the root (contracts-v2
// LibRegistry.findCanonicalName), so a name that points its subregistry at
// another name's registry does not rename that registry's tokens.

const ROOT = '0x1000000000000000000000000000000000000001';
const ETH = '0x2000000000000000000000000000000000000002';
const VENDOR = '0x3000000000000000000000000000000000000003'; // vendor.eth's registry
const OTHER = '0x4000000000000000000000000000000000000004'; // shopa.eth's registry
const ZERO = '0x0000000000000000000000000000000000000000';

type Registry = { parent?: [string, string]; subregistries?: Record<string, string> };

function makeService(chain: Record<string, Registry>) {
  const svc = new BlockchainService({ MAINNET_RPC_URL: 'http://127.0.0.1:1', SEPOLIA_RPC_URL: 'http://127.0.0.1:1' });
  vi.spyOn(svc, 'getV2Registries').mockResolvedValue({ root: ROOT, eth: ETH });
  const client = {
    readContract: async ({ address, functionName, args }: { address: string; functionName: string; args?: string[] }) => {
      const registry = chain[address.toLowerCase()];
      if (!registry) throw new ContractFunctionZeroDataError({ functionName });
      if (functionName === 'getParent') return registry.parent ?? [ZERO, ''];
      if (functionName === 'getSubregistry') return registry.subregistries?.[args![0]] ?? ZERO;
      throw new Error(`unexpected ${functionName}`);
    },
  };
  vi.spyOn(svc, 'executeWithFallback').mockImplementation(async (_network, operation) => ({
    result: await operation(client as never),
    usedFallback: false,
  }));
  return svc;
}

// root -> eth -> vendor.eth -> VENDOR; shopa.eth -> OTHER, which also
// points its `support` subregistry at VENDOR.
const CHAIN: Record<string, Registry> = {
  [ROOT]: { subregistries: { eth: ETH } },
  [ETH]: { parent: [ROOT, 'eth'], subregistries: { vendor: VENDOR, shopa: OTHER } },
  [VENDOR]: { parent: [ETH, 'vendor'] },
  [OTHER]: { parent: [ETH, 'shopa'], subregistries: { support: VENDOR } },
};

describe('BlockchainService.findCanonicalRegistryName', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('names a registry by its own parent chain, not by another name that points at it', async () => {
    expect(await makeService(CHAIN).findCanonicalRegistryName('sepolia', VENDOR)).toBe('vendor.eth');
  });

  it('names the ETHRegistry eth and the root registry ""', async () => {
    const svc = makeService(CHAIN);
    expect(await svc.findCanonicalRegistryName('sepolia', ETH)).toBe('eth');
    expect(await svc.findCanonicalRegistryName('sepolia', ROOT)).toBe('');
  });

  it('accepts a mixed-case address', async () => {
    expect(await makeService(CHAIN).findCanonicalRegistryName('sepolia', VENDOR.toUpperCase().replace('0X', '0x'))).toBe('vendor.eth');
  });

  it('is null when the registry claims a parent that does not point back at it', async () => {
    // The registry claims shopa.eth's `support`, but vendor.eth no longer
    // points at it either: claiming a parent alone names nothing.
    const chain = {
      ...CHAIN,
      [VENDOR]: { parent: [OTHER, 'support'] as [string, string] },
      [OTHER]: { parent: [ETH, 'shopa'] as [string, string] },
    };
    expect(await makeService(chain).findCanonicalRegistryName('sepolia', VENDOR)).toBeNull();
  });

  it('follows a registry moved under another parent that points at it', async () => {
    const chain = { ...CHAIN, [VENDOR]: { parent: [OTHER, 'support'] as [string, string] } };
    expect(await makeService(chain).findCanonicalRegistryName('sepolia', VENDOR)).toBe('support.shopa.eth');
  });

  it('is null for a registry with no parent, or a contract without getParent()', async () => {
    const svc = makeService({ ...CHAIN, [VENDOR]: {} });
    expect(await svc.findCanonicalRegistryName('sepolia', VENDOR)).toBeNull();
    expect(await svc.findCanonicalRegistryName('sepolia', '0x5000000000000000000000000000000000000005')).toBeNull();
  });

  it('is null for a label a name cannot have', async () => {
    const chain = {
      ...CHAIN,
      [ETH]: { parent: [ROOT, 'eth'] as [string, string], subregistries: { 'a.b': VENDOR } },
      [VENDOR]: { parent: [ETH, 'a.b'] as [string, string] },
    };
    expect(await makeService(chain).findCanonicalRegistryName('sepolia', VENDOR)).toBeNull();
  });

  it('is null for a parent chain that never reaches the root', async () => {
    const A = '0x6000000000000000000000000000000000000006';
    const B = '0x7000000000000000000000000000000000000007';
    const chain = {
      [A]: { parent: [B, 'a'] as [string, string], subregistries: { b: B } },
      [B]: { parent: [A, 'b'] as [string, string], subregistries: { a: A } },
    };
    const svc = makeService(chain);
    expect(await svc.findCanonicalRegistryName('sepolia', A)).toBeNull();
    // Stops at the first repeated registry: A -> B -> A, one step each.
    expect(svc.executeWithFallback).toHaveBeenCalledTimes(2);
  });

  it('is null for a chain deeper than a name can have labels', async () => {
    // r0 -> r1 -> ... -> r40, each a distinct registry, none of them the root.
    const reg = (i: number) => `0x${(0x9000 + i).toString(16).padStart(40, '0')}`;
    const chain: Record<string, Registry> = {};
    for (let i = 0; i < 40; i++) {
      chain[reg(i)] = { ...chain[reg(i)], parent: [reg(i + 1), `l${i}`] };
      chain[reg(i + 1)] = { ...chain[reg(i + 1)], subregistries: { [`l${i}`]: reg(i) } };
    }
    const svc = makeService(chain);
    expect(await svc.findCanonicalRegistryName('sepolia', reg(0))).toBeNull();
    expect(svc.executeWithFallback).toHaveBeenCalledTimes(33);
  });

  it('throws UpstreamError when the chain cannot be read', async () => {
    const svc = makeService(CHAIN);
    vi.spyOn(svc, 'executeWithFallback').mockRejectedValue(new UpstreamError('All RPC clients failed'));
    await expect(svc.findCanonicalRegistryName('sepolia', VENDOR)).rejects.toBeInstanceOf(UpstreamError);
  });
});
