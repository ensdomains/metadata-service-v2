import { describe, it, expect, vi } from 'vitest';
import { WebhookService, timingSafeEqualHex, MAX_WEBHOOK_BODY_BYTES } from '../src/services/webhook';

// --- helpers ---

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

// Mirror of zigens computeWebhookSignature: HMAC-SHA256(hexDecode(secret), "{ts}.{body}")
async function signZigens(secretHex: string, ts: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', hexToBytes(secretHex) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${body}`) as BufferSource);
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

// Minimal Hono Context double: only what WebhookService touches. The request is
// a real Request (c.req.raw), whose body can be read once.
function makeCtx(body: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  const raw = new Request('https://metadata.test/webhook', {
    method: 'POST', headers, body, duplex: 'half',
  } as RequestInit);
  const textSpy = vi.fn(() => raw.text());
  return {
    textSpy,
    req: {
      raw,
      text: textSpy,
      header: (name: string) => raw.headers.get(name) ?? undefined,
    },
    json: (obj: any, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } }),
  } as any;
}

// Fakes for the cache layers WebhookService writes through.
function makeFakes() {
  const cache = {
    delete: vi.fn(async () => {}),
    deleteByPrefix: vi.fn(async () => {}),
  };
  const svgCacheKv = {
    list: vi.fn(async () => ({ keys: [{ name: 'svg:vitalik.eth:migrated:518:518' }] })),
    delete: vi.fn(async () => {}),
  };
  const metadataCacheKv = {
    list: vi.fn(async () => ({
      keys: [
        { name: 'meta:v2:mainnet:registry:vitalik.eth' },
        { name: 'meta:v2:sepolia:namewrapper:vitalik.eth' },
        { name: 'meta:v2:mainnet:registry:other.eth' }, // must NOT be deleted
      ],
    })),
    delete: vi.fn(async () => {}),
  };
  const storageManager = {
    delete: vi.fn(async () => {}),
    deleteByPrefix: vi.fn(async () => {}),
  };
  return { cache, svgCacheKv, metadataCacheKv, storageManager };
}

function makeService(config: any, fakes = makeFakes()) {
  const svc = new WebhookService(
    fakes.cache as any,
    config,
    fakes.svgCacheKv as any,
    fakes.storageManager as any,
    fakes.metadataCacheKv as any,
  );
  return { svc, fakes };
}

const SECRET = '0'.repeat(64); // 32 zero bytes, hex-encoded (zigens format)

function validEvent(overrides: Record<string, any> = {}) {
  return {
    event_type: 'NameRegistered',
    protocol: 'v2',
    block_number: 100,
    tx_hash: '0xabc',
    log_index: 0,
    contract_address: '0xdef',
    name: 'vitalik.eth',
    namehash: '0x123',
    data: '{}',
    timestamp: Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

describe('timingSafeEqualHex', () => {
  it('returns true for equal strings', () => {
    expect(timingSafeEqualHex('abcdef', 'abcdef')).toBe(true);
  });
  it('returns false for different strings of equal length', () => {
    expect(timingSafeEqualHex('abcdef', 'abcde0')).toBe(false);
  });
  it('returns false for different lengths', () => {
    expect(timingSafeEqualHex('abc', 'abcdef')).toBe(false);
  });
});

describe('WebhookService: a token whose name is not canonical', () => {
  it("evicts the token's own metadata entries as well as the registered name's", async () => {
    const { namehash } = await import('viem/ens');
    const { svc, fakes } = makeService({ requireAuth: false, allowUnauthenticated: true });
    const res = await svc.handleWebhook(makeCtx(JSON.stringify(validEvent({ name: 'OpenSea.eth' }))));

    expect(res.status).toBe(200);
    const node = namehash('OpenSea.eth');
    const deleted = fakes.metadataCacheKv.delete.mock.calls.map((call) => String((call as unknown[])[0])).sort();
    expect(deleted).toEqual([
      'meta:v2:mainnet:namewrapper:opensea.eth',
      `meta:v2:mainnet:namewrapper:opensea.eth:${node}`,
      'meta:v2:mainnet:registry:opensea.eth',
      `meta:v2:mainnet:registry:opensea.eth:${node}`,
      'meta:v2:sepolia:namewrapper:opensea.eth',
      `meta:v2:sepolia:namewrapper:opensea.eth:${node}`,
      'meta:v2:sepolia:registry:opensea.eth',
      `meta:v2:sepolia:registry:opensea.eth:${node}`,
    ]);
  });

  it('MetadataCacheService.invalidate evicts the same keys', async () => {
    const { MetadataCacheService } = await import('../src/services/metadata-cache');
    const { namehash } = await import('viem/ens');
    const kv = { delete: vi.fn(async () => {}) };
    await new MetadataCacheService(kv as unknown as KVNamespace).invalidate('OpenSea.eth');
    const deleted = kv.delete.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(deleted).toHaveLength(8);
    expect(deleted).toContain('meta:v2:mainnet:namewrapper:opensea.eth');
    expect(deleted).toContain(`meta:v2:mainnet:namewrapper:opensea.eth:${namehash('OpenSea.eth')}`);
  });

  it('a canonical name evicts only its own entries', async () => {
    const { svc, fakes } = makeService({ requireAuth: false, allowUnauthenticated: true });
    await svc.handleWebhook(makeCtx(JSON.stringify(validEvent({ name: 'opensea.eth' }))));
    expect(fakes.metadataCacheKv.delete).toHaveBeenCalledTimes(4);
  });
});

describe('WebhookService (zigens contract)', () => {
  describe('no auth required', () => {
    it('accepts a valid payload and invalidates caches', async () => {
      const { svc, fakes } = makeService({ requireAuth: false, allowUnauthenticated: true });
      const body = JSON.stringify(validEvent());
      const res = await svc.handleWebhook(makeCtx(body));

      expect(res.status).toBe(200);
      // internal caches: 3 keys × 2 networks
      expect(fakes.cache.delete).toHaveBeenCalledTimes(6);
      // batch caches flushed
      expect(fakes.cache.deleteByPrefix).toHaveBeenCalledWith('batch:', 'indexer');
      // metadata cache: deterministic direct-key deletes — every network ×
      // registryType combination for THIS name (no namespace listing, which
      // silently breaks past KV's 1000-key list page).
      expect(fakes.metadataCacheKv.delete).toHaveBeenCalledTimes(4);
      expect(fakes.metadataCacheKv.delete).toHaveBeenCalledWith('meta:v2:mainnet:registry:vitalik.eth');
      expect(fakes.metadataCacheKv.delete).toHaveBeenCalledWith('meta:v2:mainnet:namewrapper:vitalik.eth');
      expect(fakes.metadataCacheKv.delete).toHaveBeenCalledWith('meta:v2:sepolia:registry:vitalik.eth');
      expect(fakes.metadataCacheKv.delete).toHaveBeenCalledWith('meta:v2:sepolia:namewrapper:vitalik.eth');
      expect(fakes.metadataCacheKv.delete).not.toHaveBeenCalledWith('meta:v2:mainnet:registry:other.eth');
      // image caches
      expect(fakes.svgCacheKv.list).toHaveBeenCalledWith({ prefix: 'svg:vitalik.eth:', cursor: undefined });
      expect(fakes.storageManager.deleteByPrefix).toHaveBeenCalledWith('avatars/vitalik.eth:');
      expect(fakes.storageManager.deleteByPrefix).toHaveBeenCalledWith('svg/svg:vitalik.eth:');
    });

    it('reads the request body exactly once, through the size-capped read', async () => {
      const { svc } = makeService({ requireAuth: false, allowUnauthenticated: true });
      const ctx = makeCtx(JSON.stringify(validEvent()));
      const getReader = vi.spyOn(ctx.req.raw.body, 'getReader');
      expect((await svc.handleWebhook(ctx)).status).toBe(200);
      expect(getReader).toHaveBeenCalledTimes(1);
      expect(ctx.textSpy).not.toHaveBeenCalled(); // c.req.text() reads with no cap
    });

    it('no-ops invalidation for a name-less (namehash-only) event', async () => {
      const { svc, fakes } = makeService({ requireAuth: false, allowUnauthenticated: true });
      const body = JSON.stringify(validEvent({ name: null }));
      const res = await svc.handleWebhook(makeCtx(body));
      expect(res.status).toBe(200);
      expect(fakes.cache.delete).not.toHaveBeenCalled();
      expect(fakes.metadataCacheKv.delete).not.toHaveBeenCalled();
    });

    it('flushes expiry caches for lifecycle events', async () => {
      const { svc, fakes } = makeService({ requireAuth: false, allowUnauthenticated: true });
      await svc.handleWebhook(makeCtx(JSON.stringify(validEvent({ event_type: 'NameRenewed' }))));
      expect(fakes.cache.deleteByPrefix).toHaveBeenCalledWith('expiring:', 'indexer');
    });
  });

  describe('fail-closed auth', () => {
    it('rejects with 503 when no secret is configured and dev override is off', async () => {
      const { svc, fakes } = makeService({ requireAuth: false }); // no secret, no allowUnauthenticated
      const res = await svc.handleWebhook(makeCtx(JSON.stringify(validEvent())));
      expect(res.status).toBe(503);
      // nothing invalidated when rejected
      expect(fakes.cache.delete).not.toHaveBeenCalled();
    });
  });

  describe('signature verification', () => {
    it('accepts a correctly signed request', async () => {
      const { svc } = makeService({ requireAuth: true, secret: SECRET });
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify(validEvent({ timestamp: ts }));
      const sig = await signZigens(SECRET, ts, body);
      const res = await svc.handleWebhook(makeCtx(body, {
        'X-Webhook-Signature': sig,
        'X-Webhook-Timestamp': String(ts),
      }));
      expect(res.status).toBe(200);
    });

    it('rejects an invalid signature with 401', async () => {
      const { svc } = makeService({ requireAuth: true, secret: SECRET });
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify(validEvent({ timestamp: ts }));
      const res = await svc.handleWebhook(makeCtx(body, {
        'X-Webhook-Signature': 'sha256=' + 'f'.repeat(64),
        'X-Webhook-Timestamp': String(ts),
      }));
      expect(res.status).toBe(401);
    });

    it('rejects a missing signature with 401', async () => {
      const { svc } = makeService({ requireAuth: true, secret: SECRET });
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify(validEvent({ timestamp: ts }));
      const res = await svc.handleWebhook(makeCtx(body, { 'X-Webhook-Timestamp': String(ts) }));
      expect(res.status).toBe(401);
    });

    it('rejects a missing timestamp with 401', async () => {
      const { svc } = makeService({ requireAuth: true, secret: SECRET });
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify(validEvent({ timestamp: ts }));
      const sig = await signZigens(SECRET, ts, body);
      const res = await svc.handleWebhook(makeCtx(body, { 'X-Webhook-Signature': sig }));
      expect(res.status).toBe(401);
    });

    it('rejects a stale timestamp (replay) with 401', async () => {
      const { svc } = makeService({ requireAuth: true, secret: SECRET, toleranceSecs: 300 });
      const staleTs = Math.floor(Date.now() / 1000) - 1000; // > tolerance
      const body = JSON.stringify(validEvent({ timestamp: staleTs }));
      const sig = await signZigens(SECRET, staleTs, body);
      const res = await svc.handleWebhook(makeCtx(body, {
        'X-Webhook-Signature': sig,
        'X-Webhook-Timestamp': String(staleTs),
      }));
      expect(res.status).toBe(401);
    });
  });

  describe('body size cap', () => {
    // A signed, otherwise valid event whose body is exactly `size` bytes.
    async function signedEventOfSize(size: number) {
      const ts = Math.floor(Date.now() / 1000);
      const unpadded = JSON.stringify(validEvent({ timestamp: ts, data: '' })).length;
      const body = JSON.stringify(validEvent({ timestamp: ts, data: ' '.repeat(size - unpadded) }));
      const headers = { 'X-Webhook-Signature': await signZigens(SECRET, ts, body), 'X-Webhook-Timestamp': String(ts) };
      return { body, headers };
    }

    // A stream of `bytes` in `chunkSize` pieces, counting the pieces pulled.
    function chunked(bytes: Uint8Array, chunkSize: number) {
      const counter = { pulled: 0 };
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = bytes.subarray(counter.pulled * chunkSize, (counter.pulled + 1) * chunkSize);
          counter.pulled++;
          if (chunk.length === 0) controller.close();
          else controller.enqueue(chunk);
        },
      });
      return { stream, counter };
    }

    it('413s a body whose Content-Length is over the cap without reading it; one at the cap passes', async () => {
      const { svc, fakes } = makeService({ requireAuth: true, secret: SECRET });

      const atCap = await signedEventOfSize(MAX_WEBHOOK_BODY_BYTES);
      const ok = makeCtx(atCap.body, { ...atCap.headers, 'Content-Length': String(MAX_WEBHOOK_BODY_BYTES) });
      expect((await svc.handleWebhook(ok)).status).toBe(200);
      fakes.cache.delete.mockClear();

      const over = await signedEventOfSize(MAX_WEBHOOK_BODY_BYTES + 1);
      const ctx = makeCtx(over.body, { ...over.headers, 'Content-Length': String(MAX_WEBHOOK_BODY_BYTES + 1) });
      const getReader = vi.spyOn(ctx.req.raw.body, 'getReader');
      const res = await svc.handleWebhook(ctx);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'Payload too large' });
      expect(getReader).not.toHaveBeenCalled();
      expect(ctx.textSpy).not.toHaveBeenCalled();
      expect(fakes.cache.delete).not.toHaveBeenCalled();
    });

    it('413s a streamed body without Content-Length as soon as it passes the cap; a normal one passes', async () => {
      const { svc, fakes } = makeService({ requireAuth: true, secret: SECRET });

      // A normal signed event, in small pieces that split its multi-byte characters.
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify(validEvent({ timestamp: ts, data: '{"note":"café ✓"}' }));
      const normal = chunked(new TextEncoder().encode(body), 7);
      const ok = makeCtx(normal.stream, {
        'X-Webhook-Signature': await signZigens(SECRET, ts, body),
        'X-Webhook-Timestamp': String(ts),
      });
      expect(ok.req.raw.headers.get('Content-Length')).toBeNull();
      expect((await svc.handleWebhook(ok)).status).toBe(200);
      fakes.cache.delete.mockClear();

      // 1 MiB in 16 KiB pieces: the read stops at the 5th piece (80 KiB).
      const big = await signedEventOfSize(1024 * 1024);
      const over = chunked(new TextEncoder().encode(big.body), 16 * 1024);
      const ctx = makeCtx(over.stream, big.headers);
      expect(ctx.req.raw.headers.get('Content-Length')).toBeNull();
      const res = await svc.handleWebhook(ctx);
      expect(res.status).toBe(413);
      expect(over.counter.pulled).toBeLessThanOrEqual(6);
      expect(fakes.cache.delete).not.toHaveBeenCalled();
    });
  });

  describe('payload validation', () => {
    it('rejects invalid JSON with 400', async () => {
      const { svc } = makeService({ requireAuth: false, allowUnauthenticated: true });
      const res = await svc.handleWebhook(makeCtx('not json{'));
      expect(res.status).toBe(400);
    });

    it('rejects a payload missing event_type with 400', async () => {
      const { svc } = makeService({ requireAuth: false, allowUnauthenticated: true });
      const bad = validEvent();
      delete (bad as any).event_type;
      const res = await svc.handleWebhook(makeCtx(JSON.stringify(bad)));
      expect(res.status).toBe(400);
    });

    it('rejects a malformed domain name with 400', async () => {
      const { svc } = makeService({ requireAuth: false, allowUnauthenticated: true });
      const res = await svc.handleWebhook(makeCtx(JSON.stringify(validEvent({ name: 'noTld' }))));
      expect(res.status).toBe(400);
    });
  });
});
