import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { D1NameGenerations } from '../src/services/name-generation';

// Real SQLite with the migration's schema; node:sqlite is feature-detected as in d1-canonical-name.test.ts.
const nodeRequire = createRequire(import.meta.url);
let DatabaseSync: typeof import('node:sqlite').DatabaseSync | null = null;
try {
  ({ DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite'));
} catch {
  console.warn('[name-generation.test] node:sqlite unavailable on this Node — skipping');
}

describe.skipIf(!DatabaseSync)('D1NameGenerations', () => {
  function generations() {
    const sqlite = new DatabaseSync!(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/003_name_generation.sql', import.meta.url), 'utf8'));
    const stmt = (sql: string, params: unknown[] = []): unknown => ({
      bind: (...p: unknown[]) => stmt(sql, p),
      run: async () => ({ success: true, results: [], meta: sqlite.prepare(sql).run(...(params as never[])) }),
      first: async () => sqlite.prepare(sql).get(...(params as never[])) ?? null,
    });
    return new D1NameGenerations({ prepare: (sql: string) => stmt(sql) } as D1Database);
  }

  it('is 0 for a name that was never bumped', async () => {
    expect(await generations().get('fox.eth')).toBe(0);
  });

  it('goes up by one on each bump', async () => {
    const store = generations();
    await store.bump('fox.eth');
    await store.bump('fox.eth');
    expect(await store.get('fox.eth')).toBe(2);
    expect(await store.get('other.eth')).toBe(0);
  });

  it('records when the name was last bumped', async () => {
    const store = generations();
    expect(await store.lastPurgedAt('fox.eth')).toBe(0);
    const before = Date.now();
    await store.bump('fox.eth');
    expect(await store.lastPurgedAt('Fox.eth')).toBeGreaterThanOrEqual(before);
  });

  it('shares one generation across spellings of a name', async () => {
    const store = generations();
    await store.bump('FOX.eth');
    expect(await store.get('fox.eth')).toBe(1);
    expect(await store.get('Fox.ETH')).toBe(1);
  });
});
