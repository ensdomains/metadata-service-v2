import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { ImageCacheService } from '../src/services/image-cache';
import { StorageManager } from '../src/utils/storage';
import { ImageGenerationService } from '../src/services/image';
import { AvatarService } from '../src/services/avatar';
import type { NameGenerations } from '../src/services/name-generation';
import { sepolia } from 'viem/chains';
import { createMockKV, createMockR2 } from './mocks/hono-env';

// Mock adaptive-layout-composer
vi.mock('adaptive-layout-composer', () => ({
  createDynamicSVGImage: vi.fn().mockResolvedValue(new TextEncoder().encode('<svg>Mock SVG</svg>')),
}));

// Mock ENS utilities
vi.mock('../src/utils/ens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ens')>()),
  getCharacterSet: vi.fn().mockReturnValue('latin'),
  getSegmentLength: vi.fn().mockReturnValue({ type: 'short', length: 4 }),
  validateEnsName: vi.fn().mockReturnValue(true),
  canonicalizeName: (n: string) => n.toLowerCase(),
}));

// Mock AvatarService
vi.mock('../src/services/avatar', () => ({
  AvatarService: vi.fn().mockImplementation(function () { return {
    getAvatarImage: vi.fn().mockResolvedValue(null),
    getTextRecord: vi.fn().mockResolvedValue(null),
    getAvatarBase64: vi.fn().mockResolvedValue(null),
  }; }),
}));

describe('ImageCacheService', () => {
  let svgCacheKv: KVNamespace;
  let r2Bucket: R2Bucket;
  let storage: StorageManager;
  let imageService: ImageGenerationService;
  let avatarService: AvatarService;
  let imageCacheService: ImageCacheService;
  let generation: number;
  let generations: NameGenerations;
  let executionCtx: ExecutionContext;
  let waitUntilPromises: Promise<unknown>[];

  beforeEach(() => {
    svgCacheKv = createMockKV();
    r2Bucket = createMockR2();
    storage = new StorageManager(r2Bucket);
    avatarService = new AvatarService('https://mainnet.test.rpc', sepolia);
    imageService = new ImageGenerationService(avatarService);
    generation = 0;
    generations = {
      get: vi.fn(async () => generation),
      lastPurgedAt: vi.fn(async () => 0),
      bump: vi.fn(async () => { generation += 1; }),
    };
    imageCacheService = new ImageCacheService(svgCacheKv, storage, imageService, avatarService, 'sepolia', generations);

    waitUntilPromises = [];
    executionCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => { waitUntilPromises.push(p); }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;
  });

  const defaultOptions = {
    name: 'nick.eth',
    migrationStatus: 'unmigrated' as const,
  };

  describe('L1 fresh hit', () => {
    it('should return immediately from KV without touching R2 or origin', async () => {
      const entry = JSON.stringify({
        svg: '<svg>Cached</svg>',
        createdAt: Date.now(), // fresh
        softTtl: 300,
        avatarHash: '',
        migrationStatus: 'unmigrated',
      });
      (svgCacheKv.get as Mock).mockResolvedValue(entry);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBe('<svg>Cached</svg>');
      expect(result.cacheStatus).toBe('hit');
      expect(r2Bucket.get).not.toHaveBeenCalled();
      expect(executionCtx.waitUntil).not.toHaveBeenCalled();
    });
  });

  describe('L1 stale hit', () => {
    it('should return stale data and trigger background revalidation', async () => {
      const entry = JSON.stringify({
        svg: '<svg>Stale</svg>',
        createdAt: Date.now() - 400_000, // 400s old, past 300s softTtl
        softTtl: 300,
        avatarHash: '',
        migrationStatus: 'unmigrated',
      });
      (svgCacheKv.get as Mock).mockResolvedValue(entry);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBe('<svg>Stale</svg>');
      expect(result.cacheStatus).toBe('stale');
      expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);

      // Wait for background revalidation to complete
      await Promise.all(waitUntilPromises);
    });
  });

  describe('L1 miss + L2 hit', () => {
    it('should return from R2 and backfill KV in background', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null); // L1 miss
      vi.mocked(r2Bucket.get).mockResolvedValue({
        text: vi.fn().mockResolvedValue('<svg>R2 SVG</svg>'),
        arrayBuffer: vi.fn(),
        body: null,
        bodyUsed: false,
        blob: vi.fn(),
        json: vi.fn(),
      } as unknown as R2ObjectBody);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBe('<svg>R2 SVG</svg>');
      expect(result.cacheStatus).toBe('stale');
      // Should backfill KV
      expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
      await Promise.all(waitUntilPromises);
      expect(svgCacheKv.put).toHaveBeenCalled();
    });
  });

  describe('Full miss (L3 origin)', () => {
    it('should generate from origin and write back to all tiers', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null); // L1 miss
      vi.mocked(r2Bucket.get).mockResolvedValue(null); // L2 miss

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBeDefined();
      expect(result.cacheStatus).toBe('miss');
      // Should write back to KV + R2
      expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
      await Promise.all(waitUntilPromises);
      expect(svgCacheKv.put).toHaveBeenCalled();
      expect(r2Bucket.put).toHaveBeenCalled();
    });
  });

  describe('Avatar R2 cache hit', () => {
    it('should use R2 avatar instead of RPC resolution', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      // First r2Bucket.get for SVG returns null, second for avatar returns data
      vi.mocked(r2Bucket.get)
        .mockResolvedValueOnce(null) // SVG miss
        .mockResolvedValueOnce({
          // A real PNG signature: cached avatars are re-classified by their bytes.
          arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer),
          text: vi.fn(),
          body: null,
          bodyUsed: false,
        } as unknown as R2ObjectBody);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.cacheStatus).toBe('miss');
      // Avatar RPC should NOT be called because R2 avatar was found
      expect(avatarService.getAvatarImage).not.toHaveBeenCalled();
    });
  });

  describe('Write-back failure', () => {
    it('should not affect response when KV write fails', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      vi.mocked(svgCacheKv.put).mockRejectedValue(new Error('KV write error'));

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBeDefined();
      expect(result.cacheStatus).toBe('miss');
      // Background write-back fails silently
      await Promise.all(waitUntilPromises);
    });
  });

  describe('KV read failure', () => {
    it('should fall through to R2 when KV read fails', async () => {
      (svgCacheKv.get as Mock).mockRejectedValue(new Error('KV read error'));
      vi.mocked(r2Bucket.get).mockResolvedValue({
        text: vi.fn().mockResolvedValue('<svg>R2 Fallback</svg>'),
        arrayBuffer: vi.fn(),
        body: null,
        bodyUsed: false,
      } as unknown as R2ObjectBody);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBe('<svg>R2 Fallback</svg>');
    });
  });

  describe('Corrupted KV JSON', () => {
    it('should fall through when KV entry has invalid JSON', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue('not valid json{{{');
      vi.mocked(r2Bucket.get).mockResolvedValue(null);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      // Falls through to origin
      expect(result.cacheStatus).toBe('miss');
    });
  });

  describe('invalidate', () => {
    it('should clear KV and R2 entries for a domain', async () => {
      vi.mocked(svgCacheKv.list).mockResolvedValue({
        keys: [
          { name: 'svg:nick.eth:unmigrated:classic:gradient:518:518' },
          { name: 'svg:nick.eth:migrated:modern:solid:518:518' },
        ],
        list_complete: true,
        cursor: '',
        cacheStatus: null,
      } as unknown as KVNamespaceListResult<unknown, string>);

      vi.mocked(r2Bucket.list).mockResolvedValue({
        objects: [{ key: 'svg/svg:nick.eth:unmigrated:classic:gradient:518:518.svg' }],
        truncated: false,
        cursor: undefined,
      } as unknown as R2Objects);

      await imageCacheService.invalidate('nick.eth');

      // KV deletes
      expect(svgCacheKv.delete).toHaveBeenCalledTimes(2);
      // R2 deletes: avatar + SVG prefix items
      expect(r2Bucket.delete).toHaveBeenCalled();
    });
  });

  describe('getTtlConfig', () => {
    it('should return correct TTLs for native/migrated', () => {
      const config = imageCacheService.getTtlConfig('native');
      expect(config.softTtl).toBe(21600);
      expect(config.hardTtl).toBe(86400);
      expect(config.r2MaxAge).toBe(86400);
    });

    it('should return correct TTLs for unmigrated', () => {
      const config = imageCacheService.getTtlConfig('unmigrated');
      expect(config.softTtl).toBe(300);
      expect(config.hardTtl).toBe(1800);
      expect(config.r2MaxAge).toBe(3600);
    });

    it('should return default TTLs for unknown status', () => {
      const config = imageCacheService.getTtlConfig('unknown');
      expect(config.softTtl).toBe(3600);
      expect(config.hardTtl).toBe(21600);
      expect(config.r2MaxAge).toBe(21600);
    });
  });

  describe('Avatar RPC failure (avatarFailed)', () => {
    it('should NOT cache SVG when avatar fetch throws', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      // Avatar RPC throws (network error, timeout, etc.)
      vi.mocked(avatarService.getAvatarImage).mockRejectedValue(new Error('RPC timeout'));

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBeDefined();
      expect(result.cacheStatus).toBe('miss');
      // Should NOT write back — avatarFailed prevents caching no-background SVGs
      expect(executionCtx.waitUntil).not.toHaveBeenCalled();
    });

    it('should still cache when avatar is genuinely absent (null)', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      // Avatar returns null (name has no avatar set) — not a failure
      vi.mocked(avatarService.getAvatarImage).mockResolvedValue(null);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.cacheStatus).toBe('miss');
      // SHOULD write back — no avatar is a valid state
      expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
      await Promise.all(waitUntilPromises);
      expect(svgCacheKv.put).toHaveBeenCalled();
    });

    it('tells the caller the avatar failed, and does not let the image service look it up again', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      vi.mocked(avatarService.getAvatarImage).mockRejectedValueOnce(new Error('RPC timeout')).mockResolvedValueOnce(null);

      const failed = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      const absent = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      // The route uses this to skip the edge cache and send a short Cache-Control.
      expect(failed.avatarFailed).toBe(true);
      expect(absent.avatarFailed).toBe(false);
      // One lookup per render: a second one would double the wait on an outage.
      expect(avatarService.getAvatarImage).toHaveBeenCalledTimes(2);
      expect(avatarService.getAvatarBase64).not.toHaveBeenCalled();
    });
  });

  describe('Theme record', () => {
    it("looks up a v2 name's `theme` record and draws the card with it", async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      vi.mocked(avatarService.getTextRecord).mockResolvedValueOnce('#E72A96');
      const generate = vi.spyOn(imageService, 'generateDomainImage');

      await imageCacheService.getImage('nick.eth', { ...defaultOptions, migrationStatus: 'native' }, executionCtx);

      expect(avatarService.getTextRecord).toHaveBeenCalledWith('nick.eth', 'theme');
      expect(generate.mock.calls[0][0]).toMatchObject({ themeRecord: '#E72A96' });
    });

    it('does not look the theme up for the v1 card', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);

      await imageCacheService.getImage('nick.eth', { ...defaultOptions, migrationStatus: 'unmigrated' }, executionCtx);

      expect(avatarService.getTextRecord).not.toHaveBeenCalled();
    });

    it('does not cache a card whose theme lookup failed, and says so', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      vi.mocked(avatarService.getTextRecord).mockRejectedValueOnce(new Error('RPC timeout'));

      const result = await imageCacheService.getImage('nick.eth', { ...defaultOptions, migrationStatus: 'native' }, executionCtx);
      await Promise.all(waitUntilPromises);

      expect(result.avatarFailed).toBe(true);
      expect(svgCacheKv.put).not.toHaveBeenCalled();
    });
  });

  describe('Label measurement failure (measureFailed)', () => {
    it('does not cache a card whose label fell back to the built-in measurement', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);
      vi.spyOn(imageService, 'generateDomainImage').mockResolvedValue({
        svg: '<svg>degraded</svg>', contentType: 'image/svg+xml', size: { width: 518, height: 518 }, measureFailed: true,
      });

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      // The route then skips the edge cache and sends a short Cache-Control.
      expect(result.avatarFailed).toBe(true);
      expect(executionCtx.waitUntil).not.toHaveBeenCalled();
    });
  });

  describe('Stale revalidation with avatar failure', () => {
    it('should skip revalidation write-back when avatar fetch fails during background refresh', async () => {
      // Serve stale entry
      const entry = JSON.stringify({
        svg: '<svg>Stale</svg>',
        createdAt: Date.now() - 400_000,
        softTtl: 300,
        avatarHash: '',
        migrationStatus: 'unmigrated',
      });
      (svgCacheKv.get as Mock).mockResolvedValue(entry);
      // During background revalidation, avatar RPC fails
      vi.mocked(avatarService.getAvatarImage).mockRejectedValue(new Error('timeout'));

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBe('<svg>Stale</svg>');
      expect(result.cacheStatus).toBe('stale');
      // Background revalidation fires but should NOT overwrite cache
      await Promise.all(waitUntilPromises);
      expect(svgCacheKv.put).not.toHaveBeenCalled();
    });
  });

  describe('R2 avatar with content type', () => {
    it('should use an R2 avatar with a stored content type (type re-derived from its bytes)', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      // SVG miss, then avatar hit with JPEG content type
      vi.mocked(r2Bucket.get)
        .mockResolvedValueOnce(null) // SVG key miss
        .mockResolvedValueOnce({     // avatar hit
          arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).buffer),
          httpMetadata: { contentType: 'image/jpeg' },
          text: vi.fn(),
          body: null,
          bodyUsed: false,
        } as unknown as R2ObjectBody);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.cacheStatus).toBe('miss');
      expect(result.svg).toBeDefined();
      // Avatar RPC should NOT be called — R2 avatar was used
      expect(avatarService.getAvatarImage).not.toHaveBeenCalled();
    });
  });

  describe('R2 read failure', () => {
    it('should fall through to origin when R2 read throws', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockRejectedValue(new Error('R2 unavailable'));

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.svg).toBeDefined();
      expect(result.cacheStatus).toBe('miss');
    });
  });

  describe('Name generation', () => {
    const staleEntry = JSON.stringify({
      svg: '<svg>Stale</svg>',
      createdAt: Date.now() - 400_000,
      softTtl: 300,
      avatarHash: '',
      migrationStatus: 'unmigrated',
    });
    const bumpDuringAvatarLookup = () =>
      vi.mocked(avatarService.getAvatarImage).mockImplementation(async (name) => {
        await generations.bump(name);
        return null;
      });

    it('does not cache a draw when the generation changes during it', async () => {
      bumpDuringAvatarLookup();

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      expect(result.cacheStatus).toBe('miss');
      expect(svgCacheKv.put).not.toHaveBeenCalled();
      expect(r2Bucket.put).not.toHaveBeenCalled();
    });

    it('does not cache a background redraw when the generation changes during it', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(staleEntry);
      bumpDuringAvatarLookup();

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      expect(result.cacheStatus).toBe('stale');
      expect(avatarService.getAvatarImage).toHaveBeenCalled();
      expect(svgCacheKv.put).not.toHaveBeenCalled();
      expect(r2Bucket.put).not.toHaveBeenCalled();
    });

    it('does not copy an R2 card into KV when the generation changes after reading it', async () => {
      vi.mocked(r2Bucket.get).mockImplementation(async () => {
        await generations.bump('nick.eth');
        return { text: vi.fn().mockResolvedValue('<svg>R2 SVG</svg>') } as Partial<R2ObjectBody> as R2ObjectBody;
      });

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      expect(result.svg).toBe('<svg>R2 SVG</svg>');
      expect(svgCacheKv.put).not.toHaveBeenCalled();
    });

    it('removes the KV card when the generation changes during the write', async () => {
      vi.mocked(svgCacheKv.put).mockImplementation(async () => {
        await generations.bump('nick.eth');
      });

      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      const written = vi.mocked(svgCacheKv.put).mock.calls[0][0];
      expect(svgCacheKv.delete).toHaveBeenCalledExactlyOnceWith(written);
    });

    it('reports a draw the generation changed during as not current', async () => {
      bumpDuringAvatarLookup();

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(await result.stillCurrent).toBe(false);
    });

    it('reports a card the generation changed during the write of as not current', async () => {
      vi.mocked(svgCacheKv.put).mockImplementation(async () => {
        await generations.bump('nick.eth');
      });

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(await result.stillCurrent).toBe(false);
    });

    it('reports an R2 card the generation changed after reading as not current', async () => {
      vi.mocked(r2Bucket.get).mockImplementation(async () => {
        await generations.bump('nick.eth');
        return { text: vi.fn().mockResolvedValue('<svg>R2 SVG</svg>') } as Partial<R2ObjectBody> as R2ObjectBody;
      });

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(await result.stillCurrent).toBe(false);
    });

    it('reports a draw with an unchanged generation as current', async () => {
      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(await result.stillCurrent).toBe(true);
    });

    it('does not read the generation on a fresh KV hit', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(JSON.stringify({ ...JSON.parse(staleEntry), createdAt: Date.now() }));

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      expect(result.cacheStatus).toBe('hit');
      expect(generations.get).not.toHaveBeenCalled();
    });

    it('still caches when the generation is unchanged', async () => {
      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      expect(result.cacheStatus).toBe('miss');
      expect(svgCacheKv.put).toHaveBeenCalledTimes(1);
      expect(r2Bucket.put).toHaveBeenCalledWith(expect.stringMatching(/^svg\//), expect.anything(), expect.anything());
    });

    it('keeps the stored avatar copy under the generation its draw started with', async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      vi.mocked(avatarService.getAvatarImage).mockResolvedValue({ buffer: Buffer.from(png), mimeType: 'image/png' });

      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await generations.bump('nick.eth');
      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);

      const avatarReads = vi.mocked(r2Bucket.get).mock.calls.map(([key]) => key).filter((key) => key.startsWith('avatars/'));
      const avatarWrites = vi.mocked(r2Bucket.put).mock.calls.map(([key]) => key).filter((key) => key.startsWith('avatars/'));
      expect(avatarReads).toEqual(['avatars/nick.eth:sepolia:0', 'avatars/nick.eth:sepolia:1']);
      expect(avatarWrites).toEqual(['avatars/nick.eth:sepolia:0', 'avatars/nick.eth:sepolia:1']);
    });

    it('keeps the R2 card under the generation its draw started with', async () => {
      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);
      await generations.bump('nick.eth');
      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      const cardKeys = (calls: unknown[][]) => calls.map(([key]) => String(key)).filter((key) => key.startsWith('svg/'));
      expect(cardKeys(vi.mocked(r2Bucket.get).mock.calls)).toEqual([
        expect.stringMatching(/^svg\/svg:nick\.eth:.*:0\.svg$/),
        expect.stringMatching(/^svg\/svg:nick\.eth:.*:1\.svg$/),
      ]);
      expect(cardKeys(vi.mocked(r2Bucket.put).mock.calls)).toEqual([
        expect.stringMatching(/:0\.svg$/),
        expect.stringMatching(/:1\.svg$/),
      ]);
    });

    it('draws fresh when asked, without reading the KV or R2 card', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(staleEntry);

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx, { fresh: true });
      await Promise.all(waitUntilPromises);

      expect(result.cacheStatus).toBe('miss');
      expect(svgCacheKv.get).not.toHaveBeenCalled();
      expect(vi.mocked(r2Bucket.get).mock.calls.map(([key]) => key)).not.toContainEqual(expect.stringMatching(/^svg\//));
      expect(svgCacheKv.put).toHaveBeenCalledTimes(1);
    });

    it('serves but does not cache a draw whose generation cannot be read', async () => {
      vi.mocked(generations.get).mockRejectedValue(new Error('D1 unavailable'));

      const result = await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      await Promise.all(waitUntilPromises);

      expect(result.cacheStatus).toBe('miss');
      expect(result.svg).toBeDefined();
      expect(svgCacheKv.put).not.toHaveBeenCalled();
      expect(r2Bucket.put).not.toHaveBeenCalled();
      expect(vi.mocked(r2Bucket.get).mock.calls.map(([key]) => key)).not.toContainEqual(expect.stringMatching(/^avatars\//));
    });
  });

  describe('Cache key determinism', () => {
    it('should produce different keys for different params', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);

      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      const firstCallKey = vi.mocked(svgCacheKv.get).mock.calls[0][0];

      (svgCacheKv.get as Mock).mockClear();
      vi.mocked(r2Bucket.get).mockResolvedValue(null);

      const differentOptions = {
        ...defaultOptions,
        migrationStatus: 'native' as const,
      };
      await imageCacheService.getImage('nick.eth', differentOptions, executionCtx);
      const secondCallKey = vi.mocked(svgCacheKv.get).mock.calls[0][0];

      expect(firstCallKey).not.toBe(secondCallKey);
      expect(firstCallKey).toContain('unmigrated');
      expect(secondCallKey).toContain('native');
    });

    it('should produce same key for same params', async () => {
      (svgCacheKv.get as Mock).mockResolvedValue(null);
      vi.mocked(r2Bucket.get).mockResolvedValue(null);

      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      const firstCallKey = vi.mocked(svgCacheKv.get).mock.calls[0][0];

      (svgCacheKv.get as Mock).mockClear();
      vi.mocked(r2Bucket.get).mockResolvedValue(null);

      await imageCacheService.getImage('nick.eth', defaultOptions, executionCtx);
      const secondCallKey = vi.mocked(svgCacheKv.get).mock.calls[0][0];

      expect(firstCallKey).toBe(secondCallKey);
    });
  });
});
