import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ContractFunctionZeroDataError } from 'viem';
import { BlockchainService, ENS_V2_CONTRACTS } from '../src/services/blockchain';
import { UpstreamError } from '../src/services/errors';
import { dnsDecodeName, dnsEncodeName } from '../src/utils/ens';

// BlockchainService.findCanonicalRegistryName: a registry's name is the
// UniversalHelper's findCanonicalName (the two-way getParent()/getSubregistry()
// walk up to the root), so another name pointing its subregistry at a
// registry does not rename that registry's tokens.

const REGISTRY = '0x3000000000000000000000000000000000000003';

function makeService(answer: (registry: string) => `0x${string}`) {
  const svc = new BlockchainService({ MAINNET_RPC_URL: 'http://127.0.0.1:1', SEPOLIA_RPC_URL: 'http://127.0.0.1:1' });
  const calls: Array<{ address: string; args?: unknown[] }> = [];
  const client = {
    readContract: async ({ address, functionName, args }: { address: string; functionName: string; args?: unknown[] }) => {
      calls.push({ address, args });
      if (functionName !== 'findCanonicalName') throw new Error(`unexpected ${functionName}`);
      return answer(args![0] as string);
    },
  };
  vi.spyOn(svc, 'executeWithFallback').mockImplementation(async (_network, operation) => ({
    result: await operation(client as never),
    usedFallback: false,
  }));
  return { svc, calls };
}

describe('BlockchainService.findCanonicalRegistryName', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it("asks the network's UniversalHelper and decodes the name", async () => {
    const { svc, calls } = makeService(() => dnsEncodeName('vendor.eth'));
    expect(await svc.findCanonicalRegistryName('sepolia', REGISTRY)).toBe('vendor.eth');
    expect(calls).toEqual([{ address: ENS_V2_CONTRACTS.sepolia.universalHelper, args: [REGISTRY] }]);
  });

  it('names the root registry ""', async () => {
    const { svc } = makeService(() => '0x00');
    expect(await svc.findCanonicalRegistryName('sepolia', REGISTRY)).toBe('');
  });

  it('is null for a registry with no canonical name (empty answer)', async () => {
    const { svc } = makeService(() => '0x');
    expect(await svc.findCanonicalRegistryName('sepolia', REGISTRY)).toBeNull();
  });

  it('is null when the helper reverts (not a registry)', async () => {
    const { svc } = makeService(() => {
      throw new ContractFunctionZeroDataError({ functionName: 'findCanonicalName' });
    });
    expect(await svc.findCanonicalRegistryName('sepolia', REGISTRY)).toBeNull();
  });

  it('throws UpstreamError when the chain cannot be read', async () => {
    const { svc } = makeService(() => '0x');
    vi.spyOn(svc, 'executeWithFallback').mockRejectedValue(new UpstreamError('All RPC clients failed'));
    await expect(svc.findCanonicalRegistryName('sepolia', REGISTRY)).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe('dnsDecodeName', () => {
  it('decodes what dnsEncodeName encodes', () => {
    for (const name of ['eth', 'vendor.eth', 'a.b.c.eth', 'ünï.eth']) {
      expect(dnsDecodeName(dnsEncodeName(name))).toBe(name);
    }
    expect(dnsDecodeName('0x00')).toBe('');
  });

  it.each([
    ['empty', '0x'],
    ['no terminator', '0x03657468'],
    ['bytes past the terminator', '0x036574680000'],
    ['a label running past the end', '0x05657468'],
    ['a label with a dot', '0x03612e6200'],
    ['a label that is not UTF-8', '0x02ffff00'],
  ] as const)('is null for %s', (_what, encoded) => {
    expect(dnsDecodeName(encoded)).toBeNull();
  });
});
