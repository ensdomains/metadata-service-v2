import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, parseAbi } from 'viem';
import { sepolia } from 'viem/chains';
import { BlockchainService } from '../src/services/blockchain';
import { MetadataService, DomainExpiredError } from '../src/services/metadata';
import { UpstreamError } from '../src/services/errors';
import { labelhash } from '../src/utils/ens';

// WEB-2227: a token's own name (asGiven) reads the v2 ETHRegistry slot of its
// raw label, not the canonical one. OpenSea.eth and opensea.eth are different
// slots. The fake registry below answers per raw labelhash, as the contract
// does, and records every id it is asked about.

// The ETHRegistry reads this service makes (as in v2-case-canonicalization.test.ts).
const REGISTRY_V2_ABI = parseAbi([
  'function getStatus(uint256 anyId) view returns (uint8)',
  'struct State { uint8 status; uint64 expiry; address latestOwner; uint256 tokenId; uint256 resource; }',
  'function getState(uint256 anyId) view returns (State)',
]);

const ETH_REGISTRY = '0x1111111111111111111111111111111111111111' as const;
const ROOT_REGISTRY = '0x2222222222222222222222222222222222222222' as const;
const OWNER = '0x00000000000000000000000000000000000000A1';
const ZERO = '0x0000000000000000000000000000000000000000';
// One instant for the whole file, so a fixture's expiry and the value a test
// expects can never straddle a second boundary.
const NOW_SEC = BigInt(Math.floor(Date.now() / 1000));
const nowSec = () => NOW_SEC;
const DAY = 86400n;

const canonicalId = (id: bigint) => id & ~0xffn;
const idOf = (label: string) => canonicalId(BigInt(labelhash(label)));

// label -> v2 expiry; absent = AVAILABLE
type Slots = Map<bigint, bigint>;

function makeBlockchain(slots: Slots, opts: { unreadable?: boolean } = {}) {
  const asked: Array<{ fn: string; id: bigint }> = [];
  const client = createPublicClient({
    chain: sepolia,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method !== 'eth_call') throw new Error(`unexpected method ${method}`);
        const { data } = (params as [{ to: string; data: `0x${string}` }])[0];
        const { functionName, args } = decodeFunctionData({ abi: REGISTRY_V2_ABI, data });
        const id = canonicalId(args![0] as bigint);
        asked.push({ fn: String(functionName), id });
        if (opts.unreadable) throw new Error('execution reverted: rpc down');
        const expiry = slots.get(id);
        const status = expiry === undefined ? 0 : 2;
        if (functionName === 'getStatus') {
          return encodeFunctionResult({ abi: REGISTRY_V2_ABI, functionName: 'getStatus', result: status });
        }
        return encodeFunctionResult({
          abi: REGISTRY_V2_ABI,
          functionName: 'getState',
          result: { status, expiry: expiry ?? 0n, latestOwner: expiry === undefined ? ZERO : OWNER, tokenId: id, resource: 0n },
        });
      },
    }),
  });
  const svc = new BlockchainService({ MAINNET_RPC_URL: 'http://127.0.0.1:1', SEPOLIA_RPC_URL: 'http://127.0.0.1:1' });
  const priv = svc as unknown as {
    clients: Map<string, unknown>;
    fallbackClients: Map<string, unknown[]>;
    v2RegistryCache: Map<string, { root: string; eth: string; fetchedAt: number }>;
  };
  priv.clients.set('sepolia', client);
  priv.fallbackClients.set('sepolia', []);
  priv.v2RegistryCache.set('sepolia', { root: ROOT_REGISTRY, eth: ETH_REGISTRY, fetchedAt: Date.now() });
  return { svc, asked };
}

beforeAll(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

describe('v2 ETHRegistry reads for a token\'s own name (asGiven)', () => {
  const both = () => new Map([
    [idOf('opensea'), nowSec() + 7000n * DAY], // the registered name, far future
    [idOf('OpenSea'), nowSec() + 400n * DAY], // the variant's own slot
  ]);

  it('getV2Registration reads the raw label slot: OpenSea.eth and opensea.eth differ', async () => {
    const { svc, asked } = makeBlockchain(both());
    const own = await svc.getV2Registration('sepolia', 'OpenSea.eth', { asGiven: true });
    const canonical = await svc.getV2Registration('sepolia', 'OpenSea.eth');
    expect(asked.map((a) => a.id)).toEqual([idOf('OpenSea'), idOf('opensea')]);
    expect(own).toMatchObject({ status: 2, expiry: nowSec() + 400n * DAY });
    expect(canonical).toMatchObject({ status: 2, expiry: nowSec() + 7000n * DAY });
  });

  it('isUnmigratedName reads the raw label slot', async () => {
    // Only the registered name is on v2: the variant's own slot is AVAILABLE.
    const { svc, asked } = makeBlockchain(new Map([[idOf('opensea'), nowSec() + 7000n * DAY]]));
    expect(await svc.isUnmigratedName('sepolia', 'OpenSea.eth', { asGiven: true })).toBe(true);
    expect(await svc.isUnmigratedName('sepolia', 'OpenSea.eth')).toBe(false);
    expect(asked).toEqual([{ fn: 'getStatus', id: idOf('OpenSea') }, { fn: 'getStatus', id: idOf('opensea') }]);
  });

  it('an AVAILABLE own slot is status 0, whatever the registered name holds', async () => {
    const { svc } = makeBlockchain(new Map([[idOf('opensea'), nowSec() + 7000n * DAY]]));
    expect(await svc.getV2Registration('sepolia', 'OpenSea.eth', { asGiven: true })).toMatchObject({ status: 0, expiry: 0n });
  });

  it('an unreadable registry is an UpstreamError for the own slot too', async () => {
    const { svc, asked } = makeBlockchain(both(), { unreadable: true });
    await expect(svc.getV2Registration('sepolia', 'OpenSea.eth', { asGiven: true })).rejects.toBeInstanceOf(UpstreamError);
    await expect(svc.isUnmigratedName('sepolia', 'OpenSea.eth', { asGiven: true })).rejects.toBeInstanceOf(UpstreamError);
    expect(asked.every((a) => a.id === idOf('OpenSea'))).toBe(true);
  });
});

// The same reads through MetadataService on a v2 network (sepolia), with the
// real BlockchainService over the fake registry and the v1 registrar stubbed.
function makeMetadata(slots: Slots, opts: { unreadable?: boolean; registrar?: Record<string, bigint> } = {}) {
  const { svc: blockchain, asked } = makeBlockchain(slots, opts);
  const registrar = opts.registrar ?? {};
  const getExpiry = vi.spyOn(blockchain, 'getExpiry').mockImplementation(async (_n, hash) => registrar[hash] ?? 0n);
  const svc = new MetadataService(
    { indexerV2Endpoint: 'https://zigens.test/graphql', indexerV2ApiVersion: 'v2', network: 'sepolia', fallbackToBlockchain: true, internalCacheEnabled: false, d1Enabled: false },
    { get: vi.fn().mockResolvedValue(null), put: vi.fn(), delete: vi.fn(), list: vi.fn() } as unknown as KVNamespace,
    { MAINNET_RPC_URL: 'http://127.0.0.1:1', SEPOLIA_RPC_URL: 'http://127.0.0.1:1' },
  );
  (svc as unknown as { blockchain: BlockchainService }).blockchain = blockchain;
  return { svc, asked, getExpiry };
}

describe('checkExpiry with v2 on, for a token\'s own name', () => {
  it('registered: the own slot\'s lapsed v2 expiry is a 410, though the registered name is live', async () => {
    const slots = new Map([[idOf('opensea'), nowSec() + 7000n * DAY], [idOf('OpenSea'), nowSec() - DAY]]);
    const { svc, asked } = makeMetadata(slots);
    await expect(svc.checkExpiry('OpenSea.eth', { asGiven: true })).rejects.toBeInstanceOf(DomainExpiredError);
    await expect(svc.checkExpiry('OpenSea.eth')).resolves.toBeUndefined();
    expect(asked.map((a) => a.id)).toEqual([idOf('OpenSea'), idOf('opensea')]);
  });

  it('registered: a live own slot is served though the registered name has lapsed', async () => {
    const slots = new Map([[idOf('opensea'), nowSec() - DAY], [idOf('OpenSea'), nowSec() + 400n * DAY]]);
    const { svc } = makeMetadata(slots);
    await expect(svc.checkExpiry('OpenSea.eth', { asGiven: true })).resolves.toBeUndefined();
    await expect(svc.checkExpiry('OpenSea.eth')).rejects.toBeInstanceOf(DomainExpiredError);
  });

  it('available on v2: falls back to the v1 registrar with the raw labelhash', async () => {
    const slots = new Map([[idOf('opensea'), nowSec() + 7000n * DAY]]);
    const { svc, getExpiry } = makeMetadata(slots, { registrar: { [labelhash('OpenSea')]: nowSec() - DAY } });
    await expect(svc.checkExpiry('OpenSea.eth', { asGiven: true })).rejects.toBeInstanceOf(DomainExpiredError);
    expect(getExpiry).toHaveBeenCalledWith('sepolia', labelhash('OpenSea'));
  });

  it('unreadable v2: fails open (no 410, no v1 read)', async () => {
    const { svc, asked, getExpiry } = makeMetadata(new Map(), { unreadable: true, registrar: { [labelhash('OpenSea')]: nowSec() - DAY } });
    await expect(svc.checkExpiry('OpenSea.eth', { asGiven: true })).resolves.toBeUndefined();
    expect(getExpiry).not.toHaveBeenCalled();
    expect(asked[0].id).toBe(idOf('OpenSea'));
  });
});

describe('on-chain classification of a token\'s own name (image route status)', () => {
  // A v1-subgraph record with the v2 index skipped makes statusFromSource ask the chain.
  const stubLookup = (svc: MetadataService, name: string) => {
    (svc as unknown as { fallback: Record<string, unknown> }).fallback.getDomainMetadataByNode = vi.fn().mockResolvedValue({
      data: { name, owner: { id: OWNER } }, source: 'indexerV1', usedFallback: true, v2Consulted: false, fallthroughs: 1,
    });
  };

  it('is unmigrated when only the registered name is on v2', async () => {
    const { svc, asked } = makeMetadata(new Map([[idOf('opensea'), nowSec() + 7000n * DAY]]));
    stubLookup(svc, 'OpenSea.eth');
    expect(await svc.resolveStatusForImage('sepolia', 'OpenSea.eth', { asGiven: true })).toBe('unmigrated');
    expect(asked).toEqual([{ fn: 'getStatus', id: idOf('OpenSea') }]);
  });

  it('is migrated when its own slot is on v2', async () => {
    const { svc } = makeMetadata(new Map([[idOf('OpenSea'), nowSec() + 400n * DAY]]));
    stubLookup(svc, 'OpenSea.eth');
    expect(await svc.resolveStatusForImage('sepolia', 'OpenSea.eth', { asGiven: true })).toBe('migrated');
  });
});
