// WEB-2254 (Immunefi #97210): a superseded version of the Worker, still reachable
// at its Version URL, wrote metadata to the KV cache the current release reads,
// and the links in it pointed at the host of whichever request filled the entry.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { MetadataCacheService } from '../src/services/metadata-cache';
import { MetadataService } from '../src/services/metadata';
import { parsePublicBaseUrl, DEFAULT_PUBLIC_BASE_URL } from '../src/config/public-base-url';
import type { MetadataResponse } from '../src/types/api';
import { createMockGenerations } from './mocks/hono-env';

function makeKv(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => { store.set(k, v); },
    delete: async (k: string) => { store.delete(k); },
    list: async () => ({ keys: [], list_complete: true, cursor: '' }),
  } as unknown as KVNamespace;
  return Object.assign(kv, { store });
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p: Promise<unknown>) => { pending.push(p); },
    passThroughOnException: () => {},
    drain: () => Promise.all(pending.splice(0)),
  } as unknown as ExecutionContext & { drain(): Promise<unknown> };
}

function metadataWithStatus(name: string, status: string, origin: string): MetadataResponse {
  return {
    name,
    description: `${name}, an ENS name.`,
    image: `${origin}/mainnet/registry/${name}/image`,
    attributes: [{ trait_type: 'Migration Status', display_type: 'string', value: status }],
  } as unknown as MetadataResponse;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('metadata cache version', () => {
  it('does not serve an entry an earlier version wrote', async () => {
    // The 2026-10-19 version's key and entry: fresh, and classifying a migrated
    // name as unmigrated.
    const kv = makeKv({
      'meta:mainnet:registry:nick.eth': JSON.stringify({
        metadata: metadataWithStatus('nick.eth', 'Unmigrated', 'https://old.ens-metadata.ens-cf.workers.dev'),
        createdAt: Date.now() - 60_000,
        softTtl: 3600,
        migrationStatus: 'unmigrated',
      }),
    });
    const current = metadataWithStatus('nick.eth', 'Migrated', DEFAULT_PUBLIC_BASE_URL);
    const ctx = makeCtx();

    const res = await new MetadataCacheService(kv, createMockGenerations()).get('mainnet', 'registry', 'nick.eth', ctx, async () => current);
    await ctx.drain();

    expect(res.cacheStatus).toBe('miss');
    expect(res.metadata).toBe(current);
    expect(kv.store.has('meta:v2:mainnet:registry:nick.eth')).toBe(true);
  });

  it('does not serve a v1 entry written while the mainnet indexer was stalled (WEB-2369)', async () => {
    const kv = makeKv({
      'meta:v1:mainnet:registry:nick.eth': JSON.stringify({
        metadata: metadataWithStatus('nick.eth', 'Unmigrated', DEFAULT_PUBLIC_BASE_URL),
        createdAt: Date.now() - 60_000,
        softTtl: 3600,
        migrationStatus: 'unmigrated',
      }),
    });
    const current = metadataWithStatus('nick.eth', 'Migrated', DEFAULT_PUBLIC_BASE_URL);
    const ctx = makeCtx();

    const res = await new MetadataCacheService(kv, createMockGenerations()).get('mainnet', 'registry', 'nick.eth', ctx, async () => current);
    await ctx.drain();

    expect(res.cacheStatus).toBe('miss');
    expect(res.metadata).toBe(current);
    expect(kv.store.has('meta:v2:mainnet:registry:nick.eth')).toBe(true);
  });
});

describe('metadata links', () => {
  const env = {
    METADATA_CACHE: makeKv(),
    SVG_CACHE: makeKv(),
    ASSET_BUCKET: { get: async () => null, put: async () => {}, delete: async () => {} },
    DB: undefined,
    ENSNODE_MAINNET_V1_URL: 'https://ensnode-v1.test/subgraph',
    ENSNODE_SEPOLIA_V2_URL: 'https://zigens.test/graphql',
    MAINNET_RPC_URL: 'https://rpc-mainnet.test',
    SEPOLIA_RPC_URL: 'https://rpc-sepolia.test',
    RATE_LIMIT_DISABLED: 'true',
    PUBLIC_BASE_URL: 'https://metadata.ens.domains',
    LOG_LEVEL: 'error',
  } as never;

  it('builds them from PUBLIC_BASE_URL, not the host the request came through', async () => {
    vi.spyOn(MetadataService.prototype, 'checkExpiry').mockResolvedValue(undefined);
    const getMetadata = vi.spyOn(MetadataService.prototype, 'getMetadata').mockImplementation(
      async (_network, _registryType, name, baseUrl) => metadataWithStatus(name, 'Migrated', baseUrl!),
    );

    const res = await app.request(
      'https://0123abcd-ens-metadata.ens-cf.workers.dev/mainnet/registry/links-repro.eth',
      {},
      env,
      makeCtx(),
    );

    expect(res.status).toBe(200);
    expect(getMetadata.mock.calls[0][3]).toBe('https://metadata.ens.domains');
    expect((await res.json() as MetadataResponse).image).toBe(
      'https://metadata.ens.domains/mainnet/registry/links-repro.eth/image',
    );
  });
});

describe('parsePublicBaseUrl', () => {
  it('reduces an https URL to its origin', () => {
    expect(parsePublicBaseUrl('https://ens-metadata-stage.ens-cf.workers.dev/')).toBe(
      'https://ens-metadata-stage.ens-cf.workers.dev',
    );
  });

  it('accepts http on localhost only', () => {
    expect(parsePublicBaseUrl('http://localhost:8787')).toBe('http://localhost:8787');
  });

  it('keeps the default when unset or not an https URL', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parsePublicBaseUrl(undefined)).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(parsePublicBaseUrl(' ')).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(parsePublicBaseUrl('http://metadata.ens.domains')).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(parsePublicBaseUrl('metadata.ens.domains')).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(parsePublicBaseUrl('http://evil.test')).toBe(DEFAULT_PUBLIC_BASE_URL);
  });
});
