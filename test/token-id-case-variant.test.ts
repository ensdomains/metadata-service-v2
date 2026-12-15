import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { labelhash, namehash as namehashAsGiven } from 'viem/ens';

vi.mock('../src/services/rasterize', () => ({
  RasterizeService: class {
    async rasterize() { return new Uint8Array([0x89, 0x50, 0x4e, 0x47]); }
  },
}));

import app from '../src/index';
import { IndexerService, type IndexerDomain } from '../src/services/indexer';
import { BlockchainService, CONTRACTS } from '../src/services/blockchain';
import { AvatarService } from '../src/services/avatar';
import { ResolverService } from '../src/services/resolver';
import { UpstreamError } from '../src/services/errors';

// A token whose label was registered before normalization (OpenSea.eth) is its
// own node. The token-id routes describe it as its own masked token id, with
// its own expiry, cache entry and D1 row, apart from opensea.eth.

const NOW = Date.parse('2026-11-20T00:00:00Z');
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const OWNER = '0x7bc153b2a4c8a2f3428bd0da77a901b81c6dd809';
const { registrar: REGISTRAR, nameWrapper: NAME_WRAPPER } = CONTRACTS.mainnet;

// label → expiry (unix seconds); the record of each name lives at its node as given.
const expiries = new Map<string, number>();
const records = new Map<string, IndexerDomain>();
function register(name: string, expiryIso: string) {
  const [label] = name.split('.');
  const expiry = at(expiryIso);
  expiries.set(labelhash(label), expiry);
  records.set(namehashAsGiven(name), {
    id: namehashAsGiven(name),
    name,
    labelName: label,
    labelhash: labelhash(label),
    owner: { id: OWNER },
    ownerId: OWNER,
    expiryDate: String(expiry),
    createdAt: String(at('2019-01-01T00:00:00Z')),
    protocol: 'v1',
  } as unknown as IndexerDomain);
}

register('opensea.eth', '2047-01-01T00:00:00Z');
register('OpenSea.eth', '2028-01-01T00:00:00Z');
register('ＯｐｅｎＳｅａ.eth', '2029-01-01T00:00:00Z'); // full-width: an ENSIP-15 equivalent of opensea

const wrapperToken = (name: string) => BigInt(namehashAsGiven(name)).toString();
const registrarToken = (name: string) => BigInt(labelhash(name.split('.')[0])).toString();
// The masked name the ticket expects: the token id, shortened.
const short = (hex: string) => `[${hex.slice(0, 6)}...${hex.slice(-4)}].eth`;

const store = new Map<string, string>();
const kv = {
  get: async (k: string) => store.get(k) ?? null,
  put: async (k: string, v: string) => { store.set(k, v); },
  delete: async (k: string) => { store.delete(k); },
  list: async () => ({ keys: [], list_complete: true, cursor: '' }),
  getWithMetadata: async () => ({ value: null, metadata: null }),
} as unknown as KVNamespace;

const satoshi = readFileSync(new URL('../node_modules/adaptive-layout-composer/assets/Satoshi-Bold.ttf', import.meta.url));
const satoshiBuffer = satoshi.buffer.slice(satoshi.byteOffset, satoshi.byteOffset + satoshi.byteLength);

const env = {
  METADATA_CACHE: kv,
  SVG_CACHE: kv,
  ASSET_BUCKET: {
    get: async (key: string) => (/font|satoshi/i.test(key) ? { arrayBuffer: async () => satoshiBuffer } : null),
    put: async () => {},
    delete: async () => {},
    list: async () => ({ objects: [], truncated: false }),
    head: async () => null,
  },
  DB: undefined,
  ENSNODE_MAINNET_V1_URL: 'https://ensnode-v1.test/subgraph',
  ENSNODE_MAINNET_V2_URL: 'https://zigens.test/graphql',
  ENSNODE_SEPOLIA_V2_URL: 'https://zigens-sepolia.test/graphql',
  MAINNET_RPC_URL: 'https://rpc-mainnet.test',
  SEPOLIA_RPC_URL: 'https://rpc-sepolia.test',
  // Self-links are built from PUBLIC_BASE_URL (http is allowed on localhost).
  PUBLIC_BASE_URL: 'http://localhost',
  RATE_LIMIT_DISABLED: 'true',
  LOG_LEVEL: 'error',
} as never;

let pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => { pending.push(p); },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

async function get(path: string) {
  const res = await app.request(path, {}, env, ctx);
  await Promise.allSettled(pending); // KV write-backs land before the next request
  pending = [];
  return res;
}

type Meta = {
  name: string;
  description: string;
  is_normalized: boolean;
  url: string | null;
  image: string;
  background_image?: string;
  attributes: Array<{ trait_type: string; value: unknown }>;
};
const json = async (res: Response) => (await res.json()) as Meta;
const expiryOf = (m: Meta) => m.attributes.find((a) => a.trait_type === 'Expiration Date')?.value;

// Nodes only the v1 index holds: the v2 index answers them with a clean miss.
const v1Only = new Set<string>();
const indexed = (indexer: IndexerService, node: string) =>
  (v1Only.has(node) && indexer.apiVersion !== 'v1' ? null : records.get(node) ?? null);
const getDomainByNamehash = vi.fn(async function (this: IndexerService, node: string) {
  return { domain: indexed(this, node.toLowerCase()), usedFallback: false };
});
// As the indexers do it: a name lookup lowercases the name.
const getDomain = vi.fn(async (name: string) => ({ domain: records.get(namehashAsGiven(name.toLowerCase())) ?? null, usedFallback: false }));
// Every registrar token read, for the whole file: a live verdict is cached per
// token, so a later test of the same token may not read again.
const registrarReads: string[] = [];
const getExpiry = vi.fn(async (_network: string, hash: string) => {
  registrarReads.push(hash);
  return BigInt(expiries.get(hash) ?? 0);
});
const avatarLookups = vi.fn(async () => null);

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(IndexerService.prototype, 'getDomainByNamehash').mockImplementation(getDomainByNamehash);
  vi.spyOn(IndexerService.prototype, 'getDomain').mockImplementation(getDomain);
  vi.spyOn(IndexerService.prototype, 'getMigrationStatus').mockResolvedValue({ status: null, usedFallback: false } as never);
  vi.spyOn(BlockchainService.prototype, 'isV2Configured').mockReturnValue(false);
  vi.spyOn(BlockchainService.prototype, 'getV2Registries').mockResolvedValue(null);
  vi.spyOn(BlockchainService.prototype, 'getExpiry').mockImplementation(getExpiry);
  vi.spyOn(BlockchainService.prototype, 'isUnmigratedName').mockResolvedValue(true);
  // The chain tier, as for a name nobody registered: no owner. (Every name a
  // test registers is answered by the indexer stubs above.)
  vi.spyOn(ResolverService.prototype, 'resolveName').mockImplementation(async (name: string) =>
    ({ name, resolver: { owner: '0x0000000000000000000000000000000000000000' } }) as never);
  vi.spyOn(AvatarService.prototype, 'getAvatarImage').mockImplementation(avatarLookups);
  vi.spyOn(AvatarService.prototype, 'getAvatarBase64').mockImplementation(avatarLookups);
  vi.spyOn(AvatarService.prototype, 'getTextRecord').mockImplementation(avatarLookups);
});

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(() => {
  store.clear();
  avatarLookups.mockClear();
});

const routes = [
  { route: 'NameWrapper', contract: NAME_WRAPPER, token: wrapperToken, idOf: (n: string) => namehashAsGiven(n) },
  { route: 'BaseRegistrar', contract: REGISTRAR, token: registrarToken, idOf: (n: string) => labelhash(n.split('.')[0]) },
] as const;
const variants = ['OpenSea.eth', 'ＯｐｅｎＳｅａ.eth'] as const;
// The Expiration Date attribute is in epoch ms.
const variantExpiry: Record<string, number> = { 'OpenSea.eth': Date.parse('2028-01-01T00:00:00Z'), 'ＯｐｅｎＳｅａ.eth': Date.parse('2029-01-01T00:00:00Z') };
const REAL_EXPIRY = Date.parse('2047-01-01T00:00:00Z');

describe.each(routes)('the $route token of a case or look-alike variant', ({ contract, token, idOf }) => {
  describe.each(variants)('%s', (variant) => {
    const variantPath = `/mainnet/${contract}/${token(variant)}`;
    const realPath = `/mainnet/${contract}/${token('opensea.eth')}`;

    it('is shown as its own masked token id (C1, C2, C3)', async () => {
      const res = await get(variantPath);
      expect(res.status).toBe(200);
      const meta = await json(res);
      expect(meta.name).toBe(short(idOf(variant)));
      expect(meta.is_normalized).toBe(false);
      expect(meta.url).toBeNull();
      expect(meta.description).not.toMatch(/^opensea\.eth/);
    });

    it('reports its own expiry, cold and warm (C7)', async () => {
      const cold = await json(await get(variantPath));
      const warm = await get(variantPath);
      expect(warm.headers.get('X-Cache-Status')).toBe('hit');
      expect(expiryOf(cold)).toBe(variantExpiry[variant]);
      expect(expiryOf(await json(warm))).toBe(variantExpiry[variant]);
      // The registrar was asked about the variant's own label.
      expect(registrarReads).toContain(labelhash(variant.split('.')[0]));
    });

    it('has no background image, and its image is its own masked card (C4)', async () => {
      const real = await json(await get(realPath));
      expect(real.background_image).toBe(`http://localhost/mainnet/avatar/opensea.eth`);

      const meta = await json(await get(variantPath));
      expect(meta.background_image).toBeUndefined();
      // The token route's card: the name route would canonicalize to opensea.eth.
      expect(meta.image).toBe(`http://localhost${variantPath.toLowerCase()}/image`);

      // Cached for every form of the id: a hex request that fills the cache
      // still writes the decimal URL.
      store.clear();
      const hexPath = `/mainnet/${contract}/0x${BigInt(token(variant)).toString(16)}`;
      expect((await json(await get(hexPath))).image).toBe(meta.image);

      avatarLookups.mockClear();
      const card = await get(new URL(meta.image).pathname);
      expect(card.status).toBe(200);
      const svg = await card.text();
      expect(svg).toContain(`>${short(idOf(variant))}</text>`);
      expect(svg).toContain('url(#invalidName)');
      expect(svg).not.toContain('<image');
      expect(svg.toLowerCase()).not.toContain('opensea');
      expect(avatarLookups).not.toHaveBeenCalled();
    });

    it("draws its own card without an avatar, and opensea.eth's card with opensea.eth's avatar (C4)", async () => {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      avatarLookups.mockImplementation((async (name: string) =>
        (name === 'opensea.eth' ? { buffer: png, mimeType: 'image/png' } : null)) as never);
      try {
        const realCard = await (await get(`${realPath}/image`)).text();
        expect(realCard).toContain('<image'); // the registered name's avatar is on its card

        avatarLookups.mockClear();
        const variantCard = await (await get(`${variantPath}/image`)).text();
        expect(variantCard).toContain('url(#invalidName)');
        expect(variantCard).not.toContain('<image');
        expect(variantCard).not.toContain(png.toString('base64'));
        expect(avatarLookups).not.toHaveBeenCalled();
      } finally {
        avatarLookups.mockImplementation(async () => null);
      }
    });

    it.each(['real first', 'variant first'])('has its own cache entry (%s) (C5, C9)', async (order) => {
      const paths = order === 'real first' ? [realPath, variantPath] : [variantPath, realPath];
      for (const p of paths) await get(p); // cold, written back
      const variantMeta = await json(await get(variantPath));
      const realMeta = await json(await get(realPath));

      expect(variantMeta.name).toBe(short(idOf(variant)));
      expect(expiryOf(variantMeta)).toBe(variantExpiry[variant]);
      expect(realMeta).toMatchObject({ name: 'opensea.eth', is_normalized: true, url: 'https://app.ens.domains/name/opensea.eth' });
      expect(expiryOf(realMeta)).toBe(REAL_EXPIRY);

      const type = contract === NAME_WRAPPER ? 'namewrapper' : 'registry';
      expect([...store.keys()].filter((k) => k.startsWith('meta:')).sort()).toEqual([
        `meta:v2:mainnet:${type}:opensea.eth`,
        `meta:v2:mainnet:${type}:opensea.eth:${namehashAsGiven(variant)}`,
      ]);
    });
  });
});

describe('the registered name keeps its metadata (C9, C10)', () => {
  it.each(routes)('the $route token of opensea.eth has its name, link, card and expiry', async ({ contract, token }) => {
    const meta = await json(await get(`/mainnet/${contract}/${token('opensea.eth')}`));
    expect(meta).toMatchObject({
      name: 'opensea.eth',
      is_normalized: true,
      url: 'https://app.ens.domains/name/opensea.eth',
      background_image: 'http://localhost/mainnet/avatar/opensea.eth',
    });
    expect(meta.image).toMatch(/\/mainnet\/(registry|namewrapper)\/opensea\.eth\/image$/);
    expect(expiryOf(meta)).toBe(REAL_EXPIRY);
  });

  it.each(['registry', 'namewrapper'])('the %s name route serves OpenSea.eth as opensea.eth', async (type) => {
    const lower = await json(await get(`/mainnet/${type}/opensea.eth`));
    store.clear();
    const mixed = await json(await get(`/mainnet/${type}/OpenSea.eth`));
    const strip = ({ attributes, ...m }: Meta) => ({ ...m, attributes: attributes.filter((a) => a.trait_type !== 'Last Request') });
    expect({ ...strip(mixed), last_request_date: 0 }).toEqual({ ...strip(lower), last_request_date: 0 });
    expect(mixed.name).toBe('opensea.eth');
  });
});

describe('an expiry verdict belongs to one token only (C8)', () => {
  it('an expired variant is 410 while the registered name stays live', async () => {
    register('mirror.eth', '2040-01-01T00:00:00Z');
    register('Mirror.eth', '2025-01-01T00:00:00Z'); // lapsed
    const variant = `/mainnet/${NAME_WRAPPER}/${wrapperToken('Mirror.eth')}`;
    const real = `/mainnet/${NAME_WRAPPER}/${wrapperToken('mirror.eth')}`;
    for (let i = 0; i < 2; i++) {
      expect((await get(real)).status).toBe(200);
      expect((await get(variant)).status).toBe(410);
    }
    expect((await json(await get(real))).name).toBe('mirror.eth');
  });

  it('a live variant is served while the registered name is 410', async () => {
    register('beacon.eth', '2025-01-01T00:00:00Z'); // lapsed
    register('Beacon.eth', '2030-01-01T00:00:00Z');
    const variant = `/mainnet/${REGISTRAR}/${registrarToken('Beacon.eth')}`;
    const real = `/mainnet/${REGISTRAR}/${registrarToken('beacon.eth')}`;
    for (let i = 0; i < 2; i++) {
      expect((await get(variant)).status).toBe(200);
      expect((await get(real)).status).toBe(410);
    }
    const meta = await json(await get(variant));
    expect(meta.name).toBe(short(labelhash('Beacon')));
    expect(expiryOf(meta)).toBe(Date.parse('2030-01-01T00:00:00Z'));
  });

  it.each([
    { lapses: 'Lantern.eth', stays: 'lantern.eth' },
    { lapses: 'quarry.eth', stays: 'Quarry.eth' },
  ])("$lapses lapsing after both are cached leaves $stays's cache entry and response intact", async ({ lapses, stays }) => {
    register(lapses, '2040-01-01T00:00:00Z');
    register(stays, '2041-01-01T00:00:00Z');
    const path = (n: string) => `/mainnet/${NAME_WRAPPER}/${wrapperToken(n)}`;
    const keyOf = (n: string) => `meta:v2:mainnet:namewrapper:${n.toLowerCase()}${n === n.toLowerCase() ? '' : `:${namehashAsGiven(n)}`}`;
    for (const n of [lapses, stays]) expect((await get(path(n))).status).toBe(200);
    const cached = store.get(keyOf(stays));
    expect(cached).toBeDefined();

    try {
      register(lapses, '2026-11-01T00:00:00Z'); // now in the past
      vi.setSystemTime(NOW + 10 * 60 * 1000); // past the live expiry verdict's TTL
      for (let i = 0; i < 2; i++) {
        expect((await get(path(lapses))).status).toBe(410);
        const res = await get(path(stays));
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Cache-Status')).toBe('hit');
        expect(expiryOf(await json(res))).toBe(Date.parse('2041-01-01T00:00:00Z'));
      }
      expect(store.get(keyOf(stays))).toBe(cached); // never evicted or rewritten
    } finally {
      vi.setSystemTime(NOW);
    }
  });

  it("the image route gates each token's card on its own expiry too", async () => {
    register('harbor.eth', '2040-01-01T00:00:00Z');
    register('HARBOR.eth', '2025-01-01T00:00:00Z'); // lapsed
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('HARBOR.eth')}/image`)).status).toBe(410);
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('harbor.eth')}/image`)).status).toBe(200);
  });

  it('the rasterize route: a lapsed variant is 410 while the registered name is 200', async () => {
    register('kestrel.eth', '2040-01-01T00:00:00Z');
    register('Kestrel.eth', '2025-01-01T00:00:00Z'); // lapsed
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('Kestrel.eth')}/rasterize`)).status).toBe(410);
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('kestrel.eth')}/rasterize`)).status).toBe(200);
  });

  it('the rasterize route: a live variant is 200 while the registered name is 410', async () => {
    register('osprey.eth', '2025-01-01T00:00:00Z'); // lapsed
    register('Osprey.eth', '2040-01-01T00:00:00Z');
    expect((await get(`/mainnet/${REGISTRAR}/${registrarToken('Osprey.eth')}/rasterize`)).status).toBe(200);
    expect((await get(`/mainnet/${REGISTRAR}/${registrarToken('osprey.eth')}/rasterize`)).status).toBe(410);
  });

  it('the rasterize route finds a variant by its own node, though its lowercase name is unregistered', async () => {
    register('Wren.eth', '2040-01-01T00:00:00Z'); // no wren.eth
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('Wren.eth')}/rasterize`)).status).toBe(200);
  });
});

describe('a v2 registry token whose name is not canonical', () => {
  // A user registry under wren.eth, holding the label "Sub" as given. The
  // indexer keys v2 records on the namehash as given (as zigens does).
  const USER_REGISTRY = '0x3333333333333333333333333333333333333333';
  const NAME = 'Sub.wren.eth'; // no sub.wren.eth is registered

  it('is served from its own node, masked, through resolveV2RegistryToken', async () => {
    register(NAME, '2040-01-01T00:00:00Z');
    const v2 = vi.mocked(BlockchainService.prototype.isV2Configured).mockReturnValue(true);
    const isRegistry = vi.spyOn(IndexerService.prototype, 'isRegistry').mockImplementation(async (addr: string) => addr === USER_REGISTRY);
    // The chain names the registry by where it hangs: wren.eth.
    const registryName = vi.spyOn(BlockchainService.prototype, 'findCanonicalRegistryName').mockResolvedValue('wren.eth');
    const byTokenId = vi.spyOn(IndexerService.prototype, 'getDomainByTokenId').mockImplementation(async (_id, registry) =>
      ({ domain: registry === USER_REGISTRY ? records.get(namehashAsGiven(NAME))! : null, usedFallback: false }));
    getDomainByNamehash.mockClear();
    try {
      const tokenId = BigInt(labelhash('Sub')).toString();
      const res = await get(`/mainnet/${USER_REGISTRY}/${tokenId}`);
      expect(res.status).toBe(200);
      const meta = await json(res);
      expect(meta).toMatchObject({ name: short(namehashAsGiven(NAME)), is_normalized: false, url: null });
      expect(meta.background_image).toBeUndefined();
      expect(meta.image).toBe(`http://localhost/mainnet/${USER_REGISTRY}/${tokenId}/image`);
      expect(getDomainByNamehash).toHaveBeenCalledWith(namehashAsGiven(NAME));
      expect(byTokenId).toHaveBeenCalled();
      expect([...store.keys()]).toContain(`meta:v2:mainnet:registry:sub.wren.eth:${namehashAsGiven(NAME)}`);
    } finally {
      v2.mockReturnValue(false);
      isRegistry.mockRestore();
      registryName.mockRestore();
      byTokenId.mockRestore();
    }
  });
});

describe('a variant token only the v1 index holds', () => {
  it.each(routes)('the $route token of Gallery.eth is masked, with its own expiry', async ({ contract, token, idOf }) => {
    register('gallery.eth', '2045-01-01T00:00:00Z');
    register('Gallery.eth', '2028-06-01T00:00:00Z');
    v1Only.add(namehashAsGiven('Gallery.eth'));
    const versions: string[] = [];
    getDomainByNamehash.mockImplementation(async function (this: IndexerService, node: string) {
      versions.push(this.apiVersion);
      return { domain: indexed(this, node.toLowerCase()), usedFallback: false };
    });
    try {
      const res = await get(`/mainnet/${contract}/${token('Gallery.eth')}`);
      expect(res.status).toBe(200);
      const meta = await json(res);
      expect(meta).toMatchObject({ name: short(idOf('Gallery.eth')), is_normalized: false, url: null });
      expect(meta.background_image).toBeUndefined();
      expect(expiryOf(meta)).toBe(Date.parse('2028-06-01T00:00:00Z'));
      expect(versions).toContain('v1');

      const real = await json(await get(`/mainnet/${contract}/${token('gallery.eth')}`));
      expect(real).toMatchObject({ name: 'gallery.eth', is_normalized: true });
      expect(expiryOf(real)).toBe(Date.parse('2045-01-01T00:00:00Z'));
    } finally {
      getDomainByNamehash.mockImplementation(async function (this: IndexerService, node: string) {
        return { domain: indexed(this, node.toLowerCase()), usedFallback: false };
      });
    }
  });
});

// Last: the outage trips the indexer breaker for the rest of this file.
describe('token-id errors are unchanged (C11)', () => {
  it.each(['abc', '0x', '-1', (2n ** 256n).toString()])('a malformed id %s is a 400', async (id) => {
    expect((await get(`/mainnet/${NAME_WRAPPER}/${id}`)).status).toBe(400);
  });

  it('a token no index knows is a 404', async () => {
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('nobody-has-this.eth')}`)).status).toBe(404);
  });

  it('an indexer outage is a 503', async () => {
    getDomainByNamehash.mockRejectedValueOnce(new UpstreamError('zigens down')).mockRejectedValueOnce(new UpstreamError('subgraph down'));
    expect((await get(`/mainnet/${NAME_WRAPPER}/${wrapperToken('OpenSea.eth')}`)).status).toBe(503);
  });
});
