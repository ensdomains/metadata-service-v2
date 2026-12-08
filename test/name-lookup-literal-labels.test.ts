import { describe, it, expect, vi, afterEach } from 'vitest';
import { concat, keccak256, stringToBytes } from 'viem';
import { IndexerService } from '../src/services/indexer';
import { ResolverService } from '../src/services/resolver';
import { BlockchainService } from '../src/services/blockchain';
import { labelhash, namehash } from '../src/utils/ens';

// A label written as `[hex]`, and the node of `<it>.eth` with that label hashed as text.
const ENCODED = `[${labelhash('fox').slice(2)}]`;
const NAME = `${ENCODED}.eth`;
const NODE = keccak256(concat([namehash('eth'), keccak256(stringToBytes(ENCODED))]));
const ZERO = '0x0000000000000000000000000000000000000000';

describe('name lookups for a [hex] label', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ['another name', 'fox.eth', null],
    ['the name itself', NAME, NAME],
  ])('the v1 indexer serves a row only when it carries the name (row for %s)', async (_, rowName, expected) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const indexer = new IndexerService({ primaryEndpoint: 'https://ensnode-v1.test/subgraph', apiVersion: 'v1' });
    const row = { name: rowName, isMigrated: false };
    const query = vi.fn().mockResolvedValue({ data: { domain: row }, usedFallback: false });
    (indexer as unknown as { executeQuery: typeof query }).executeQuery = query;

    expect((await indexer.getDomain(NAME)).domain?.name ?? null).toBe(expected);
    expect((await indexer.getMigrationStatus(NAME)).status?.name ?? null).toBe(expected);
    expect((await indexer.getHierarchy(NAME)).hierarchy?.name ?? null).toBe(expected);
    expect(query.mock.calls[0][1]).toEqual({ name: namehash('fox.eth') });
  });

  it('the chain fallback reads the v1 registry and registrar with its own hashes', async () => {
    const chain = {
      isV2Configured: vi.fn().mockReturnValue(false),
      getOwner: vi.fn().mockResolvedValue(ZERO),
      getResolver: vi.fn().mockResolvedValue(ZERO),
      getExpiry: vi.fn().mockResolvedValue(0n),
    };
    await new ResolverService(chain as unknown as BlockchainService).resolveName(NAME, NODE, 'mainnet');
    expect(chain.getOwner).toHaveBeenCalledWith('mainnet', NODE);
    expect(chain.getResolver).toHaveBeenCalledWith('mainnet', NODE);
    expect(chain.getExpiry).toHaveBeenCalledWith('mainnet', keccak256(stringToBytes(ENCODED)));
  });

  it('the v1 resolver read uses its own node', async () => {
    const svc = new BlockchainService({ MAINNET_RPC_URL: 'http://127.0.0.1:1', SEPOLIA_RPC_URL: 'http://127.0.0.1:1' });
    vi.spyOn(svc, 'isUnmigratedName').mockResolvedValue(true);
    const getResolver = vi.spyOn(svc, 'getResolver').mockResolvedValue(ZERO);
    await svc.getResolverV2('mainnet', NAME);
    expect(getResolver).toHaveBeenCalledWith('mainnet', NODE);
  });
});
