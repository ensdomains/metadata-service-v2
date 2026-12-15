// Tiered image cache: L1 KV → L2 R2 → L3 Origin with stale-while-revalidate
import { MIGRATION_STATUS, type SvgCacheEntry, type ImageCacheParams, type NetworkName } from '../types';
import { namehash as namehashAsGiven } from 'viem/ens';
import { canonicalizeName, isNormalized } from '../utils/ens';
import { isOnV2 } from '../utils/migration';
import type { StorageManager } from '../utils/storage';
import { toSafeImage } from './media-safety';
import type { ImageGenerationService, ImageGenerationOptions } from './image';
import type { AvatarService } from './avatar';
import { readGeneration, writeIfCurrent, type NameGenerations } from './name-generation';

// TTL configuration per migration status
interface TtlConfig {
  softTtl: number;   // seconds — serve but trigger background revalidate
  hardTtl: number;   // seconds — KV expiration
  r2MaxAge: number;   // seconds — R2 cache-control max-age
}

export type CacheStatus = 'hit' | 'stale' | 'miss';

export interface ImageCacheResult {
  svg: string;
  contentType: string;
  cacheStatus: CacheStatus;
  ttlConfig: TtlConfig;
  // True when the card is degraded: rendered without its avatar or its theme
  // because that lookup failed (not because the name has none), or with its label
  // measured without the rasterizer because it failed to start. Such a card is
  // not written to KV/R2, and routes must not cache it for long either.
  avatarFailed: boolean;
  // False when a purge raced this card's write-back, or it failed; routes then skip the edge cache.
  stillCurrent: Promise<boolean>;
}

// Compute SHA-256 hex digest of an ArrayBuffer
async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Build a deterministic cache key from name + network + image params.
// `name` stays first so the per-name invalidation prefix (`svg:${name}:`) still
// matches across both networks. `network` prevents mainnet/sepolia collisions —
// the same name renders differently per network (avatar, and the migration
// status that picks the card).
// Bump when cards rendered by older code must never be served again. v2: cards
// rendered before the avatar type allowlist could carry markup injected through
// the avatar's MIME type (WEB-1549). v3: the ENS v2 card design (no status
// badges, etherloom weave when there is no avatar). v4: the v2 card's theme
// comes from the name's `theme` record. v5: subnames one label per line, long
// names wrapped onto more lines. v6: a 40-unit accent square, and a shorter label
// for a name that shrinks to fit. v7: v1's gradient on v1 cards. v8: drop cards
// drawn while the stalled mainnet v2 indexer misclassified ENSv2 names (WEB-2369).
const CARD_CACHE_VERSION = 'v8';

function buildCacheKey(name: string, network: NetworkName, params: ImageCacheParams): string {
  // Canonical (case-insensitive) name — keep it first so the per-name invalidation
  // prefix (`svg:${name}:`) still matches across both networks. A name given in
  // another form draws its own (invalid-name) card, so it also keys on its namehash
  // as given.
  const canonical = canonicalizeName(name);
  const asGiven = name === canonical ? '' : `:${namehashAsGiven(name)}`;
  return `svg:${canonical}:${network}:${params.registryType}:${params.migrationStatus}:${params.width}:${params.height}${asGiven}:${CARD_CACHE_VERSION}`;
}

// The R2 card is per generation, so a name's purge retires it before it is deleted.
function r2CardKey(cacheKey: string, generation: number): string {
  return `${cacheKey}:${generation}`;
}

export class ImageCacheService {
  constructor(
    private svgCacheKv: KVNamespace,
    private storage: StorageManager,
    private imageService: ImageGenerationService,
    private avatarService: AvatarService,
    private network: NetworkName,
    private generations: NameGenerations,
    private bucket?: R2Bucket,
  ) {}

  // Get TTL config based on migration status
  getTtlConfig(migrationStatus: string): TtlConfig {
    switch (migrationStatus) {
      case MIGRATION_STATUS.NATIVE:
      case MIGRATION_STATUS.MIGRATED:
        return { softTtl: 21600, hardTtl: 86400, r2MaxAge: 86400 };      // 6h / 24h / 24h
      case MIGRATION_STATUS.UNMIGRATED:
        return { softTtl: 300, hardTtl: 1800, r2MaxAge: 3600 };           // 5m / 30m / 1h
      default:
        return { softTtl: 3600, hardTtl: 21600, r2MaxAge: 21600 };        // 1h / 6h / 6h
    }
  }

  // Main entry point: tiered cache lookup with stale-while-revalidate. `fresh` skips the KV and R2 cards.
  async getImage(
    name: string,
    options: ImageGenerationOptions,
    executionCtx: ExecutionContext,
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<ImageCacheResult> {
    const params: ImageCacheParams = {
      // The card of a name that isn't normalized shows the route's token id.
      registryType: options.registryType || 'registry',
      migrationStatus: options.migrationStatus || MIGRATION_STATUS.UNMIGRATED,
      width: options.size?.width || 518,
      height: options.size?.height || 518,
    };

    const cacheKey = buildCacheKey(name, this.network, params);
    const ttlConfig = this.getTtlConfig(params.migrationStatus);

    const start = Date.now();

    // --- L1: KV lookup ---
    try {
      const kvRaw = fresh ? null : await this.svgCacheKv.get(cacheKey);
      if (kvRaw) {
        const entry: SvgCacheEntry = JSON.parse(kvRaw);
        const ageSeconds = (Date.now() - entry.createdAt) / 1000;

        if (ageSeconds < entry.softTtl) {
          console.log(`[image-cache] L1 HIT ${name} (${Date.now() - start}ms, age ${Math.round(ageSeconds)}s)`);
          return { svg: entry.svg, contentType: 'image/svg+xml', cacheStatus: 'hit', ttlConfig, avatarFailed: false, stillCurrent: Promise.resolve(true) };
        }

        // Stale — return immediately, revalidate in background
        console.log(`[image-cache] L1 STALE ${name} (${Date.now() - start}ms, age ${Math.round(ageSeconds)}s > softTtl ${entry.softTtl}s) → revalidating`);
        executionCtx.waitUntil(
          this.revalidate(name, options, cacheKey, params, ttlConfig, executionCtx).catch((err) =>
            console.error(`[image-cache] background revalidate failed for ${name}:`, err),
          ),
        );
        return { svg: entry.svg, contentType: 'image/svg+xml', cacheStatus: 'stale', ttlConfig, avatarFailed: false, stillCurrent: Promise.resolve(true) };
      }
    } catch (err) {
      console.error(`[image-cache] KV read error for ${cacheKey}:`, err);
    }

    // Read before the R2 card or the draw; null means neither is cached.
    const generation = await readGeneration(this.generations, name);

    // --- L2: R2 lookup ---
    try {
      const r2Svg = fresh || generation === null ? null : await this.storage.getSvgByKey(r2CardKey(cacheKey, generation));
      if (r2Svg) {
        console.log(`[image-cache] L2 HIT ${name} (${Date.now() - start}ms) → backfilling L1`);
        // Backfill L1 in background
        const stillCurrent = writeIfCurrent(this.generations, name, generation, () => this.writeKv(cacheKey, r2Svg, '', params.migrationStatus, ttlConfig), () => this.svgCacheKv.delete(cacheKey)).catch((err) => {
          console.error(`[image-cache] KV backfill failed for ${cacheKey}:`, err);
          return false;
        });
        executionCtx.waitUntil(stillCurrent);
        return { svg: r2Svg, contentType: 'image/svg+xml', cacheStatus: 'stale', ttlConfig, avatarFailed: false, stillCurrent };
      }
    } catch (err) {
      console.error(`[image-cache] R2 read error for ${cacheKey}:`, err);
    }

    // --- L3: Origin (generate from scratch) ---
    const { svg, avatarHash, avatarFailed } = await this.generateFromOrigin(name, options, generation, executionCtx);
    console.log(`[image-cache] L3 MISS ${name} (${Date.now() - start}ms)${avatarFailed ? ' [degraded card — skipping cache]' : ' → writing back to L1+L2'}`);

    // Only cache a card that isn't degraded (see ImageCacheResult.avatarFailed)
    let stillCurrent = Promise.resolve(true);
    if (!avatarFailed) {
      stillCurrent = writeIfCurrent(this.generations, name, generation, (current) => this.writeBackAll(cacheKey, current, svg, avatarHash, params.migrationStatus, ttlConfig), () => this.svgCacheKv.delete(cacheKey)).catch((err) => {
        console.error(`[image-cache] write-back failed for ${cacheKey}:`, err);
        return false;
      });
      executionCtx.waitUntil(stillCurrent);
    }

    return { svg, contentType: 'image/svg+xml', cacheStatus: 'miss', ttlConfig, avatarFailed, stillCurrent };
  }

  // Invalidate all cache entries for a domain name
  async invalidate(name: string): Promise<void> {
    const kvPrefix = `svg:${canonicalizeName(name)}:`;
    const errors: Error[] = [];

    // KV: list and delete all keys with this prefix
    try {
      const list = await this.svgCacheKv.list({ prefix: kvPrefix });
      if (list.keys.length > 0) {
        await Promise.all(list.keys.map((k) => this.svgCacheKv.delete(k.name)));
      }
    } catch (err) {
      errors.push(err as Error);
      console.error(`[image-cache] KV invalidation failed for ${name}:`, err);
    }

    // R2: delete avatar + SVG prefix
    try {
      await Promise.all([
        // avatars are keyed `avatars/${name}:${network}:${generation}` — prefix-delete both networks
        this.storage.deleteByPrefix(`avatars/${canonicalizeName(name)}:`),
        this.storage.deleteByPrefix(`svg/svg:${canonicalizeName(name)}:`),
      ]);
    } catch (err) {
      errors.push(err as Error);
      console.error(`[image-cache] R2 invalidation failed for ${name}:`, err);
    }

    if (errors.length > 0) {
      console.warn(`[image-cache] invalidation completed with ${errors.length} error(s) for ${name}`);
    }
  }

  // --- Private helpers ---

  // Full origin generation: avatar resolve + SVG generate
  private async generateFromOrigin(
    name: string,
    options: ImageGenerationOptions,
    generation: number | null,
    ctx: ExecutionContext,
  ): Promise<{ svg: string; avatarHash: string; avatarFailed: boolean }> {
    let avatarBase64: string | undefined = options.avatarBase64;
    let avatarMimeType: string | undefined = options.avatarMimeType;
    let avatarHash = '';
    let avatarFailed = false;

    // Network-qualified avatar cache key: the same name resolves to different
    // avatars per network, so mainnet/sepolia must not share an R2 avatar entry.
    // The generation retires every copy stored before the name's last purge.
    const avatarKey = generation === null ? null : `${canonicalizeName(name)}:${this.network}:${generation}`;
    // As in v1, a name that isn't normalized gets no avatar: don't look it up.
    const wantsAvatar = isNormalized(name);

    // Only the ENS v2 card is themed. Started now, read after the avatar.
    const themeLookup: Promise<{ record: string | null; failed: boolean }> =
      wantsAvatar && options.themeRecord === undefined && isOnV2(options.migrationStatus ?? MIGRATION_STATUS.UNMIGRATED)
        ? this.avatarService.getTextRecord(name, 'theme').then(
            (record) => ({ record, failed: false }),
            (err) => {
              console.warn(`[image-cache] theme record lookup failed for ${name}:`, err);
              return { record: null, failed: true };
            },
          )
        : Promise.resolve({ record: options.themeRecord ?? null, failed: false });

    // Try R2 avatar cache first
    if (wantsAvatar && avatarKey && !avatarBase64) {
      try {
        const r2Avatar = await this.storage.getAvatar(avatarKey);
        // Re-classify the cached bytes instead of trusting the stored type:
        // objects written before the image allowlist carry whatever type the
        // remote server claimed. A rejected object falls through to a fresh
        // resolve below, which overwrites it.
        const safe = r2Avatar ? toSafeImage(new Uint8Array(r2Avatar.data)) : null;
        if (r2Avatar && safe) {
          avatarBase64 = safe.buffer.toString('base64');
          avatarMimeType = safe.mimeType;
          avatarHash = await sha256Hex(r2Avatar.data);
        }
      } catch (err) {
        console.warn(`[image-cache] R2 avatar read failed for ${name}:`, err);
      }
    }

    // If still no avatar, resolve via RPC (the expensive path)
    if (wantsAvatar && !avatarBase64) {
      try {
        const avatar = await this.avatarService.getAvatarImage(name);
        if (avatar) {
          avatarBase64 = avatar.buffer.toString('base64');
          avatarMimeType = avatar.mimeType;
          const ab = avatar.buffer.buffer.slice(
            avatar.buffer.byteOffset,
            avatar.buffer.byteOffset + avatar.buffer.byteLength,
          ) as ArrayBuffer;
          avatarHash = await sha256Hex(ab);

          // Cache avatar in R2 for next time (network-qualified key)
          if (avatarKey) {
            try {
              await this.storage.setAvatar(avatarKey, ab, avatar.mimeType);
            } catch (err) {
              console.warn(`[image-cache] R2 avatar write failed for ${name}:`, err);
            }
          }
        }
        // avatar is null → name genuinely has no avatar (avatarFailed stays false)
      } catch (err) {
        // UpstreamError (RPC, CCIP gateway or media host failure, timeout) →
        // avatar might exist but we couldn't get it. AvatarService has already
        // warned about the failure; this line only says what the card did.
        avatarFailed = true;
        console.log(`[image-cache] card for ${name} drawn without its avatar:`, err);
      }
    }

    // Generate SVG. The avatar was looked up above, so the image service must
    // not look it up again (a second lookup would double the wait on an outage).
    const theme = await themeLookup;
    const genOptions: ImageGenerationOptions = {
      ...options,
      avatarBase64,
      avatarMimeType,
      skipAvatarLookup: true,
      themeRecord: theme.record,
    };

    const image = await this.imageService.generateDomainImage(genOptions, this.bucket, ctx);
    const svg = typeof image.svg === 'string' ? image.svg : String(image.svg);

    // A label measured without the rasterizer is degraded like a missing avatar.
    return { svg, avatarHash, avatarFailed: avatarFailed || theme.failed || image.measureFailed === true };
  }

  // Background revalidation: regenerate and write back
  private async revalidate(
    name: string,
    options: ImageGenerationOptions,
    cacheKey: string,
    params: ImageCacheParams,
    ttlConfig: TtlConfig,
    ctx: ExecutionContext,
  ): Promise<void> {
    const generation = await readGeneration(this.generations, name);
    const { svg, avatarHash, avatarFailed } = await this.generateFromOrigin(name, options, generation, ctx);
    if (avatarFailed) {
      console.warn(`[image-cache] revalidate skipped for ${name}: degraded card`);
      return;
    }
    await writeIfCurrent(this.generations, name, generation, (current) => this.writeBackAll(cacheKey, current, svg, avatarHash, params.migrationStatus, ttlConfig), () => this.svgCacheKv.delete(cacheKey));
  }

  // Write SVG to KV
  private async writeKv(
    cacheKey: string,
    svg: string,
    avatarHash: string,
    migrationStatus: string,
    ttlConfig: TtlConfig,
  ): Promise<void> {
    const entry: SvgCacheEntry = {
      svg,
      createdAt: Date.now(),
      softTtl: ttlConfig.softTtl,
      avatarHash,
      migrationStatus,
    };
    await this.svgCacheKv.put(cacheKey, JSON.stringify(entry), {
      expirationTtl: ttlConfig.hardTtl,
    });
  }

  // Write back to all cache tiers
  private async writeBackAll(
    cacheKey: string,
    generation: number,
    svg: string,
    avatarHash: string,
    migrationStatus: string,
    ttlConfig: TtlConfig,
  ): Promise<void> {
    await Promise.all([
      this.writeKv(cacheKey, svg, avatarHash, migrationStatus, ttlConfig),
      this.storage.setSvgByKey(r2CardKey(cacheKey, generation), svg, ttlConfig.r2MaxAge),
    ]);
  }
}
