import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { concat, keccak256, stringToBytes } from 'viem';
import { D1Service } from '../src/services/d1';
import type { IndexerDomain } from '../src/services/indexer';
import { MetadataService } from '../src/services/metadata';
import { UpstreamError } from '../src/services/errors';
import { namehash } from '../src/utils/ens';

// D1 is the last-resort tier and is keyed by name. Rows are written lowercase
// (indexer records) or canonicalized (webhook), but reads used to bind the RAW
// request name, so a mixed-case URL like `Fox.eth` never hit its own `fox.eth`
// row and the last resort silently never fired. Every name-keyed read AND write
// must canonicalize at the storage boundary so both sides agree.

const OWNER = '0x7bc153b2a4c8a2f3428bd0da77a901b81c6dd809';
const ZERO = '0x0000000000000000000000000000000000000000';

// A label written as `[hex]`, and the node of `<it>.eth` with that label hashed as text.
const ENCODED = `[${keccak256(stringToBytes('fox')).slice(2)}]`;
const ENCODED_NAME = `${ENCODED}.eth`;
const ENCODED_NODE = keccak256(concat([namehash('eth'), keccak256(stringToBytes(ENCODED))]));

function makeDb() {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => {
        calls.push({ sql, args });
        return {
          first: async () => null,
          all: async () => ({ results: [], success: true, meta: {} }),
          run: async () => ({ success: true, meta: { changes: 1 } }),
        };
      },
    }),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
  return { db, calls };
}

describe('D1Service canonicalizes names on reads', () => {
  it('getDomain binds the canonical name', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'mainnet').getDomain('Fox.ETH');
    expect(calls[0].args).toEqual(['mainnet', 'fox.eth']);
  });

  it('getMigrationStatus reads by the canonical namehash (the row key)', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'sepolia').getMigrationStatus('Fox.ETH');
    expect(calls[0].sql).toContain('id = ?2');
    expect(calls[0].args).toEqual(['sepolia', namehash('fox.eth')]);
  });

  it('getHierarchy keys the root by the canonical namehash', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'mainnet').getHierarchy('Sub.Fox.ETH');
    expect(calls[0].args).toEqual(['mainnet', namehash('sub.fox.eth')]);
  });

  it('getDomains canonicalizes every name in the IN list', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'mainnet').getDomains(['Fox.ETH', 'BAR.eth', 'baz.eth']);
    expect(calls[0].args).toEqual(['mainnet', 'fox.eth', 'bar.eth', 'baz.eth']);
  });
});

describe('D1Service canonicalizes names on writes', () => {
  it('storeDomain stores the canonical name, id and label', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'mainnet').storeDomain({ name: 'Fox.ETH', ownerId: OWNER } as any, 'ensnode');
    const [network, id, name, labelName] = calls[0].args;
    expect(network).toBe('mainnet');
    expect(id).toBe(namehash('fox.eth'));
    expect(name).toBe('fox.eth');
    expect(labelName).toBe('fox');
  });

  it('storeMigrationStatus stores the canonical name and id', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'sepolia').storeMigrationStatus('Fox.ETH', 'migrated', { owner: OWNER });
    const [network, id, name, status] = calls[0].args;
    expect(network).toBe('sepolia');
    expect(id).toBe(namehash('fox.eth'));
    expect(name).toBe('fox.eth');
    expect(status).toBe('migrated');
  });

  it('storeHierarchy keys the root and every level by canonical names', async () => {
    const { db, calls } = makeDb();
    await new D1Service(db, 'mainnet').storeHierarchy('Fox.ETH', [
      { name: 'ETH', owner: ZERO, resolver: ZERO, level: 1 },
      { name: 'Fox.ETH', owner: OWNER, resolver: ZERO, level: 2 },
    ]);
    // DELETE by root id, then one INSERT per level.
    expect(calls[0].sql).toContain('DELETE');
    expect(calls[0].args).toEqual(['mainnet', namehash('fox.eth')]);
    expect(calls[1].args.slice(0, 3)).toEqual(['mainnet', namehash('eth'), 'eth']);
    expect(calls[2].args.slice(0, 3)).toEqual(['mainnet', namehash('fox.eth'), 'fox.eth']);
    expect(calls[2].args[6]).toBe(namehash('eth')); // parent_id resolved from the canonical level-1 name
  });

  it('a read after a write with different casing hits the same key', async () => {
    const { db, calls } = makeDb();
    const svc = new D1Service(db, 'mainnet');
    await svc.storeMigrationStatus('fox.eth', 'native', {});
    await svc.getMigrationStatus('FOX.eth');
    expect(calls[1].args[1]).toBe(calls[0].args[1]); // the id the write keyed the row by
  });
});

describe('D1Service keys a [hex] label by its own text', () => {
  it('in every row id, labelhash, parent and root', async () => {
    const { db, calls } = makeDb();
    const svc = new D1Service(db, 'mainnet');
    await svc.storeDomain({ name: ENCODED_NAME } as IndexerDomain, 'ensnode');
    await svc.storeMigrationStatus(ENCODED_NAME, 'native', {});
    await svc.getMigrationStatus(ENCODED_NAME);
    await svc.storeHierarchy(ENCODED_NAME, [
      { name: 'eth', owner: ZERO, resolver: ZERO, level: 1 },
      { name: ENCODED_NAME, owner: OWNER, resolver: ZERO, level: 2 },
      { name: `sub.${ENCODED_NAME}`, owner: OWNER, resolver: ZERO, level: 3 },
    ]);
    await svc.getHierarchy(ENCODED_NAME);

    expect(ENCODED_NODE).not.toBe(namehash('fox.eth'));
    expect(calls[0].args[1]).toBe(ENCODED_NODE);
    expect(calls[0].args[4]).toBe(keccak256(stringToBytes(ENCODED)));
    expect(calls[1].args[1]).toBe(ENCODED_NODE);
    expect(calls[2].args[1]).toBe(ENCODED_NODE);
    expect(calls[3].args[1]).toBe(ENCODED_NODE); // DELETE by root
    expect(calls[5].args.slice(0, 3)).toEqual(['mainnet', ENCODED_NODE, ENCODED_NAME]);
    expect(calls[5].args[7]).toBe(ENCODED_NODE);
    expect(calls[6].args[6]).toBe(ENCODED_NODE); // the [hex] level as a parent
    expect(calls[7].args[1]).toBe(ENCODED_NODE);
  });
});

// Rows written before names were canonicalized here keep the request's spelling
// in `name` (sync stored `Fox.eth` as given). Their `id` was always the
// namehash, which normalizes case, so a read by id still finds them. Real SQLite
// with the schema from the migrations; node:sqlite is feature-detected as in
// webhook-warming.test.ts.
const nodeRequire = createRequire(import.meta.url);
let DatabaseSync: typeof import('node:sqlite').DatabaseSync | null = null;
try {
  ({ DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite'));
} catch {
  console.warn('[d1-canonical-name.test] node:sqlite unavailable on this Node — skipping real-SQL D1 suites');
}

// The same subset of D1 the service uses, over real SQLite.
function sqliteD1() {
  const sqlite = new DatabaseSync!(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/002_network_scoping.sql', import.meta.url), 'utf8'));
  const stmt = (sql: string, params: unknown[] = []): unknown => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    run: async () => ({ success: true, results: [], meta: sqlite.prepare(sql).run(...(params as never[])) }),
    first: async () => sqlite.prepare(sql).get(...(params as never[])) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...(params as never[])), success: true, meta: {} }),
  });
  return { sqlite, db: { prepare: (sql: string) => stmt(sql) } as unknown as D1Database };
}

describe.skipIf(!DatabaseSync)('D1 migration_status rows written before canonicalization', () => {
  // A row exactly as the old storeMigrationStatus('Fox.eth', …) wrote it.
  function withOldRow() {
    const { sqlite, db } = sqliteD1();
    sqlite.prepare(`INSERT INTO migration_status (network, id, name, status, owner, expiration_date, migration_date, last_updated, sync_version)
      VALUES ('sepolia', ?, 'Fox.eth', 'migrated', ?, NULL, NULL, ?, 1)`).run(namehash('Fox.eth'), OWNER, Date.now());
    return { sqlite, d1: new D1Service(db, 'sepolia') };
  }

  it.each(['fox.eth', 'Fox.eth', 'FOX.ETH'])('is found for %s', async (name) => {
    const { d1 } = withOldRow();
    expect(await d1.getMigrationStatus(name)).toMatchObject({ name: 'Fox.eth', status: 'migrated', owner: OWNER });
  });

  it('is replaced, not duplicated, by the next write, which stores the canonical name', async () => {
    const { sqlite, d1 } = withOldRow();
    await d1.storeMigrationStatus('FOX.eth', 'native', {});
    expect(sqlite.prepare('SELECT name, status FROM migration_status').all()).toEqual([{ name: 'fox.eth', status: 'native' }]);
  });

  it('serves MetadataService.getMigrationStatus when every live source fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { d1 } = withOldRow();
    const svc = new MetadataService(
      { indexerV2Endpoint: 'https://zigens.test/graphql', network: 'sepolia', fallbackToBlockchain: true, internalCacheEnabled: false, d1Enabled: false },
      { get: vi.fn().mockResolvedValue(null), put: vi.fn(), delete: vi.fn(), list: vi.fn() } as unknown as KVNamespace,
      { MAINNET_RPC_URL: 'https://mainnet.test.rpc', SEPOLIA_RPC_URL: 'https://sepolia.test.rpc' },
    );
    const s = svc as unknown as { d1: D1Service; fallback: { getMigrationStatus: unknown } };
    s.d1 = d1;
    s.fallback.getMigrationStatus = vi.fn().mockRejectedValue(new UpstreamError('indexer and RPC down'));

    const res = await svc.getMigrationStatus('FOX.eth');
    expect(res).toMatchObject({ name: 'FOX.eth', status: 'migrated', owner: OWNER });
    vi.restoreAllMocks();
  });

  it('a name the namehash cannot hash is no row, not an error', async () => {
    const { d1 } = withOldRow();
    await expect(d1.getMigrationStatus('bad:.eth')).resolves.toBeNull();
  });
});

describe.skipIf(!DatabaseSync)('D1 rows for a name with a [hex] label', () => {
  const insertMigration = 'INSERT INTO migration_status (network, id, name, status, last_updated) VALUES (?, ?, ?, ?, ?)';
  const insertLevel = 'INSERT INTO registry_hierarchy (network, id, name, owner, resolver, level, root_domain_id, last_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

  it('are stored and read under their own key', async () => {
    const { db } = sqliteD1();
    const d1 = new D1Service(db, 'mainnet');
    await d1.storeMigrationStatus('fox.eth', 'migrated', { owner: OWNER });
    await d1.storeMigrationStatus(ENCODED_NAME, 'native', { owner: ZERO });
    expect(await d1.getMigrationStatus('fox.eth')).toMatchObject({ name: 'fox.eth', status: 'migrated', owner: OWNER });
    expect(await d1.getMigrationStatus(ENCODED_NAME)).toMatchObject({ id: ENCODED_NODE, name: ENCODED_NAME, status: 'native' });
  });

  it('a migration_status row is served only to the name stored in it', async () => {
    const { sqlite, db } = sqliteD1();
    sqlite.prepare(insertMigration).run('mainnet', namehash('fox.eth'), ENCODED_NAME, 'native', Date.now());
    expect(await new D1Service(db, 'mainnet').getMigrationStatus('fox.eth')).toBeNull();
  });

  it('hierarchy rows are served only for the name and its parents', async () => {
    const { sqlite, db } = sqliteD1();
    const root = namehash('fox.eth');
    sqlite.prepare(insertLevel).run('mainnet', namehash('eth'), 'eth', ZERO, ZERO, 1, root, Date.now());
    sqlite.prepare(insertLevel).run('mainnet', root, ENCODED_NAME, OWNER, ZERO, 2, root, Date.now());
    const rows = await new D1Service(db, 'mainnet').getHierarchy('fox.eth');
    expect(rows.map((r) => r.name)).toEqual(['eth']);
  });

  it('migration 003 drops them and keeps every other row', () => {
    const { sqlite } = sqliteD1();
    const now = Date.now();
    const insertDomain = 'INSERT INTO domains (network, id, name, label_name, labelhash, last_updated) VALUES (?, ?, ?, ?, ?, ?)';
    sqlite.prepare(insertDomain).run('mainnet', namehash('fox.eth'), ENCODED_NAME, ENCODED, namehash('fox'), now);
    sqlite.prepare(insertDomain).run('mainnet', namehash('bar.eth'), 'bar.eth', 'bar', namehash('bar'), now);
    sqlite.prepare(insertMigration).run('mainnet', namehash('fox.eth'), ENCODED_NAME, 'native', now);
    sqlite.prepare(insertMigration).run('sepolia', namehash('fox.eth'), 'fox.eth', 'migrated', now);
    const encodedRoot = namehash('sub.fox.eth');
    sqlite.prepare(insertLevel).run('mainnet', namehash('eth'), 'eth', ZERO, ZERO, 1, encodedRoot, now);
    sqlite.prepare(insertLevel).run('mainnet', namehash('fox.eth'), ENCODED_NAME, ZERO, ZERO, 2, encodedRoot, now);
    sqlite.prepare(insertLevel).run('mainnet', encodedRoot, `sub.${ENCODED_NAME}`, OWNER, ZERO, 3, encodedRoot, now);
    sqlite.prepare(insertLevel).run('sepolia', namehash('eth'), 'eth', ZERO, ZERO, 1, encodedRoot, now);

    sqlite.exec(readFileSync(new URL('../migrations/003_literal_label_keys.sql', import.meta.url), 'utf8'));

    expect(sqlite.prepare('SELECT name FROM domains').all()).toEqual([{ name: 'bar.eth' }]);
    expect(sqlite.prepare('SELECT network, name FROM migration_status').all()).toEqual([{ network: 'sepolia', name: 'fox.eth' }]);
    expect(sqlite.prepare('SELECT network, name FROM registry_hierarchy').all()).toEqual([{ network: 'sepolia', name: 'eth' }]);
  });
});
