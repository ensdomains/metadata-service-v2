import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { labelhash, namehash as namehashAsGiven } from 'viem/ens';
import { D1Service } from '../src/services/d1';
import { MetadataService } from '../src/services/metadata';
import { SyncService, DEFAULT_SYNC_CONFIG } from '../src/services/sync';
import { UpstreamError } from '../src/services/errors';
import type { IndexerDomain, IndexerService } from '../src/services/indexer';

// WEB-2227: a token whose name is a case or look-alike variant of a registered
// name (OpenSea.eth) has its own D1 row, keyed on its namehash as given, and
// the D1 fallback serves each token from its own row. Real SQLite with the
// migrations' schema.

const nodeRequire = createRequire(import.meta.url);
let DatabaseSync: typeof import('node:sqlite').DatabaseSync | null = null;
try {
  ({ DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite'));
} catch {
  console.warn('[d1-token-own-row.test] node:sqlite unavailable on this Node — skipping');
}

const OWNER = '0x7bc153b2a4c8a2f3428bd0da77a901b81c6dd809';
const REAL = 'opensea.eth';
const VARIANT = 'OpenSea.eth';
const REAL_EXPIRY = Date.parse('2047-01-01T00:00:00Z');
const VARIANT_EXPIRY = Date.parse('2028-01-01T00:00:00Z');

const record = (name: string, expiryMs: number) => ({
  id: namehashAsGiven(name),
  name,
  labelName: name.split('.')[0],
  labelhash: labelhash(name.split('.')[0]),
  owner: { id: OWNER },
  ownerId: OWNER,
  expiryDate: String(expiryMs / 1000),
  protocol: 'v1',
}) as unknown as IndexerDomain;

function sqliteD1() {
  const sqlite = new DatabaseSync!(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/002_network_scoping.sql', import.meta.url), 'utf8'));
  const stmt = (sql: string, params: unknown[] = []): unknown => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    run: async () => ({ success: true, results: [], meta: sqlite.prepare(sql).run(...(params as never[])) }),
    first: async () => sqlite.prepare(sql).get(...(params as never[])) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...(params as never[])), success: true, meta: {} }),
  });
  const batch = async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((st) => st.run()));
  return { sqlite, db: { prepare: (sql: string) => stmt(sql), batch } as unknown as D1Database };
}

type Fallback = { getDomainMetadata: ReturnType<typeof vi.fn>; getDomainMetadataByNode: ReturnType<typeof vi.fn> };

function makeService(d1: D1Service) {
  const svc = new MetadataService(
    { indexerV2Endpoint: 'https://zigens.test/graphql', indexerV2ApiVersion: 'v2', network: 'mainnet', fallbackToBlockchain: true, internalCacheEnabled: false, d1Enabled: false },
    { get: vi.fn().mockResolvedValue(null), put: vi.fn(), delete: vi.fn(), list: vi.fn() } as unknown as KVNamespace,
    { MAINNET_RPC_URL: 'https://mainnet.test.rpc', SEPOLIA_RPC_URL: 'https://sepolia.test.rpc' },
  );
  const s = svc as unknown as { d1: D1Service; sync: SyncService; fallback: Fallback; indexerV2: IndexerService };
  s.d1 = d1;
  s.sync = new SyncService(d1, s.indexerV2, DEFAULT_SYNC_CONFIG);
  const hit = (name: string) => ({ data: record(name, name === REAL ? REAL_EXPIRY : VARIANT_EXPIRY), source: 'indexerV2', usedFallback: false, v2Consulted: true, fallthroughs: 0 });
  // As the indexers answer: by name lowercased (the registered name), by node as given.
  s.fallback.getDomainMetadata = vi.fn(async (name: string) => hit(name.toLowerCase()));
  s.fallback.getDomainMetadataByNode = vi.fn(async (name: string) => hit(name));
  return { svc, fallback: s.fallback };
}

const expiryOf = (m: { attributes: Array<{ trait_type: string; value: unknown }> }) =>
  m.attributes.find((a) => a.trait_type === 'Expiration Date')?.value;

beforeAll(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

describe.skipIf(!DatabaseSync)('a case-variant token in D1 (C6)', () => {
  it.each(['registered name first', 'variant first'])('is its own row, read back through the D1 fallback (%s)', async (order) => {
    const { sqlite, db } = sqliteD1();
    const d1 = new D1Service(db, 'mainnet');
    const { svc, fallback } = makeService(d1);

    // The registered name's row as the sync writes it; the variant's through getMetadata.
    const writeReal = () => d1.storeDomain(record(REAL, REAL_EXPIRY), 'ensnode');
    const writeVariant = async () => {
      const writes: Promise<unknown>[] = [];
      await svc.getMetadata('mainnet', 'namewrapper', VARIANT, 'https://meta.test', { waitUntil: (p) => void writes.push(p) }, { asGiven: true });
      await Promise.all(writes);
    };
    if (order === 'variant first') { await writeVariant(); await writeReal(); } else { await writeReal(); await writeVariant(); }

    const rows = sqlite.prepare('SELECT id, name, expiry_date FROM domains ORDER BY name').all();
    expect(rows).toEqual([
      { id: namehashAsGiven(VARIANT), name: VARIANT, expiry_date: String(VARIANT_EXPIRY / 1000) },
      { id: namehashAsGiven(REAL), name: REAL, expiry_date: String(REAL_EXPIRY / 1000) },
    ]);

    // Every live source down: each token is served from its own row.
    fallback.getDomainMetadata.mockRejectedValue(new UpstreamError('down'));
    fallback.getDomainMetadataByNode.mockRejectedValue(new UpstreamError('down'));

    const variant = await svc.getMetadata('mainnet', 'namewrapper', VARIANT, 'https://meta.test', undefined, { asGiven: true });
    expect(variant).toMatchObject({ is_normalized: false, url: null });
    expect(variant.name).toBe(`[${namehashAsGiven(VARIANT).slice(0, 6)}...${namehashAsGiven(VARIANT).slice(-4)}].eth`);
    expect(variant.background_image).toBeUndefined();
    expect(expiryOf(variant)).toBe(VARIANT_EXPIRY);

    const real = await svc.getMetadata('mainnet', 'namewrapper', REAL, 'https://meta.test');
    expect(real).toMatchObject({ name: REAL, is_normalized: true, url: `https://app.ens.domains/name/${REAL}` });
    expect(expiryOf(real)).toBe(REAL_EXPIRY);
  });

  it('a fresh variant row is not written again', async () => {
    const { db } = sqliteD1();
    const d1 = new D1Service(db, 'mainnet');
    const { svc } = makeService(d1);
    const store = vi.spyOn(d1, 'storeDomain');
    for (let i = 0; i < 2; i++) {
      const writes: Promise<unknown>[] = [];
      await svc.getMetadata('mainnet', 'namewrapper', VARIANT, 'https://meta.test', { waitUntil: (p) => void writes.push(p) }, { asGiven: true });
      await Promise.all(writes);
    }
    expect(store).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledWith(expect.objectContaining({ name: VARIANT }), 'ensnode', { asGiven: true });
  });

  it('a name read without asGiven still binds the canonical name', async () => {
    const { db } = sqliteD1();
    const d1 = new D1Service(db, 'mainnet');
    await d1.storeDomain(record(REAL, REAL_EXPIRY), 'ensnode');
    expect((await d1.getDomain(VARIANT))?.name).toBe(REAL);
    expect(await d1.getDomain(VARIANT, { asGiven: true })).toBeNull();
  });
});

describe.skipIf(!DatabaseSync)('the stale sync and a token\'s own row', () => {
  it('refreshes it by its node and leaves no stale row', async () => {
    const { sqlite, db } = sqliteD1();
    const d1 = new D1Service(db, 'mainnet');
    await d1.storeDomain(record(REAL, REAL_EXPIRY), 'ensnode');
    await d1.storeDomain(record(VARIANT, VARIANT_EXPIRY), 'ensnode', { asGiven: true });
    sqlite.prepare('UPDATE domains SET last_updated = ?').run(Date.now() - 2 * DEFAULT_SYNC_CONFIG.staleThreshold);

    const RENEWED = Date.parse('2030-01-01T00:00:00Z');
    const indexer = {
      // By node: each token's own record (the variant has since been renewed).
      getDomainByNamehash: vi.fn(async (node: string) => ({
        domain: node === namehashAsGiven(VARIANT) ? record(VARIANT, RENEWED) : null, usedFallback: false,
      })),
      // By name, as the indexer does it: lowercased.
      getDomains: vi.fn(async (names: string[]) => ({
        domains: names.map((n) => record(n.toLowerCase(), REAL_EXPIRY)), usedFallback: false,
      })),
      getMigrationStatus: vi.fn(async () => ({ status: null, usedFallback: false })),
      getHierarchy: vi.fn(async () => ({ hierarchy: null, usedFallback: false })),
    };
    const sync = new SyncService(d1, indexer as unknown as IndexerService, DEFAULT_SYNC_CONFIG);

    await sync.syncStaleRecords();

    expect(indexer.getDomainByNamehash).toHaveBeenCalledWith(namehashAsGiven(VARIANT));
    expect(indexer.getDomains.mock.calls.flat(2)).toEqual([REAL]); // never the variant's name
    const rows = sqlite.prepare('SELECT id, name, expiry_date FROM domains ORDER BY name').all();
    expect(rows).toEqual([
      { id: namehashAsGiven(VARIANT), name: VARIANT, expiry_date: String(RENEWED / 1000) },
      { id: namehashAsGiven(REAL), name: REAL, expiry_date: String(REAL_EXPIRY / 1000) },
    ]);
    expect(await d1.findStaleDomains(DEFAULT_SYNC_CONFIG.staleThreshold)).toEqual([]);
  });
});

describe.skipIf(!DatabaseSync)('the stale sync keeps a token\'s own row under its own name', () => {
  it('stores the node\'s record as the token\'s row whatever spelling the indexer returns', async () => {
    const { sqlite, db } = sqliteD1();
    const d1 = new D1Service(db, 'mainnet');
    await d1.storeDomain(record(REAL, REAL_EXPIRY), 'ensnode');
    await d1.storeDomain(record(VARIANT, VARIANT_EXPIRY), 'ensnode', { asGiven: true });
    sqlite.prepare('UPDATE domains SET last_updated = ? WHERE name = ?').run(Date.now() - 2 * DEFAULT_SYNC_CONFIG.staleThreshold, VARIANT);

    const RENEWED = Date.parse('2030-01-01T00:00:00Z');
    const indexer = {
      // The variant's node, answered under another spelling of its name.
      getDomainByNamehash: vi.fn(async () => ({ domain: record(REAL, RENEWED), usedFallback: false })),
      getDomains: vi.fn(async () => ({ domains: [], usedFallback: false })),
      getMigrationStatus: vi.fn(async () => ({ status: null, usedFallback: false })),
      getHierarchy: vi.fn(async () => ({ hierarchy: null, usedFallback: false })),
    };
    await new SyncService(d1, indexer as unknown as IndexerService, DEFAULT_SYNC_CONFIG).syncStaleRecords();

    expect(sqlite.prepare('SELECT id, name, expiry_date FROM domains ORDER BY name').all()).toEqual([
      { id: namehashAsGiven(VARIANT), name: VARIANT, expiry_date: String(RENEWED / 1000) },
      { id: namehashAsGiven(REAL), name: REAL, expiry_date: String(REAL_EXPIRY / 1000) },
    ]);
    expect(await d1.findStaleDomains(DEFAULT_SYNC_CONFIG.staleThreshold)).toEqual([]);
  });
});
