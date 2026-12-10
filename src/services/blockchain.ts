import {
  createPublicClient,
  PublicClient,
  Transport,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  HttpRequestError,
  RawContractError,
  TimeoutError,
  type ReadContractParameters,
} from 'viem';
import { getResolver as ensGetResolver } from '@ensdomains/ensjs/public';
import { getWrapperData as ensGetWrapperData } from '@ensdomains/ensjs/public/v1';
import { getNameRegistryAddress, getOwner as ensGetOwnerV2 } from '@ensdomains/ensjs/public/v2';
import type { ChainWithEns } from '@ensdomains/ensjs/chain';
import { registryOwnerSnippet, registryResolverSnippet } from '@ensdomains/ensjs-abi/registry';
import { baseRegistrarNameExpiresSnippet } from '@ensdomains/ensjs-abi/v1/baseRegistrar';
import {
  permissionedRegistryGetResolverSnippet,
  permissionedRegistryGetStateSnippet,
  permissionedRegistryGetStatusSnippet,
} from '@ensdomains/ensjs-abi/v2/permissionedRegistry';
import { ccipBudgetedHttp, guardedCcipRequest } from './ccip-request';
import { NETWORKS, SUPPORTED_NETWORKS, type EnsChain, type NetworkName, type V1Contracts, type V2Contracts } from '../config/networks';
import type { NetworkConfig } from '../types';
import { namehash, labelhash, canonicalizeName, dnsDecodeName, eth2ldLabel, isEmptyAddress } from '../utils/ens';
import { RequestDeadlineError, UpstreamError } from './errors';
import {
  beginRpcAttempt,
  deadlineFetch,
  endpointFailure,
  markEndpointFailed,
  raceRequestDeadline,
  timeLeftForAttempt,
} from './request-budget';

// Per-call RPC timeout. A healthy node answers an eth_call in well under a
// second; a primary plus three fallbacks at one attempt each (20s) fit the
// request deadline (request-budget.ts).
const RPC_TIMEOUT_MS = 5_000;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

// Per-network contract address lookups, derived from the central registry
// (src/config/networks.ts, itself derived from ensjs). Typed by NetworkName so
// `CONTRACTS[network]` needs no cast.
export const CONTRACTS: Record<NetworkName, V1Contracts> =
  Object.fromEntries(SUPPORTED_NETWORKS.map((n) => [n, NETWORKS[n].contracts])) as Record<NetworkName, V1Contracts>;

export const ENS_V2_CONTRACTS: Record<NetworkName, V2Contracts> =
  Object.fromEntries(SUPPORTED_NETWORKS.map((n) => [n, NETWORKS[n].v2])) as Record<NetworkName, V2Contracts>;

// @ensdomains/ensjs-abi has no snippet for these two views (yet), so they live
// here until it does.
export const UNIVERSAL_RESOLVER_ROOT_REGISTRY_ABI = [
  {
    inputs: [],
    name: 'ROOT_REGISTRY',
    outputs: [{ name: '', type: 'address' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

export const UNIVERSAL_HELPER_CANONICAL_NAME_ABI = [
  {
    inputs: [{ name: 'registry', type: 'address' }],
    name: 'findCanonicalName',
    outputs: [{ name: '', type: 'bytes' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

// viem does not export its CCIP-read error classes; match them by name.
const OFFCHAIN_LOOKUP_ERRORS = new Set([
  'OffchainLookupError',
  'OffchainLookupResponseMalformedError',
  'OffchainLookupSenderMismatchError',
]);

/**
 * True when `error` says the RPC endpoint itself is down: it timed out, or it
 * could not be reached (an HttpRequestError with no HTTP status: connection
 * refused or reset). A 429 or 5xx, or a JSON-RPC rate limit, is often one
 * moment's load, not a reason to drop the endpoint for the rest of the
 * request. A revert, empty return data or a failed CCIP-read (whose gateway the
 * name's owner chooses) is an answer about the name, not about the endpoint.
 */
function isTransportFailure(error: unknown): boolean {
  let transport = false;
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 16; e = e.cause, depth++) {
    if (
      e instanceof ContractFunctionRevertedError ||
      e instanceof ContractFunctionZeroDataError ||
      e instanceof ExecutionRevertedError ||
      e instanceof RawContractError ||
      OFFCHAIN_LOOKUP_ERRORS.has(e.name)
    ) {
      return false;
    }
    if (e instanceof TimeoutError || (e instanceof HttpRequestError && e.status === undefined)) {
      transport = true;
    }
  }
  return transport;
}

/** True when the contract itself answered with a revert (or no data). */
function isRevert(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 16; e = e.cause, depth++) {
    if (
      e instanceof ContractFunctionRevertedError ||
      e instanceof ContractFunctionZeroDataError ||
      e instanceof ExecutionRevertedError ||
      e instanceof RawContractError
    ) {
      return true;
    }
  }
  return false;
}

/**
 * ensjs actions want a client whose chain carries the ENS contracts
 * (addEnsContracts). Our clients are built from exactly those chains
 * (config/networks.ts), so the cast only restores what `PublicClient` erases.
 */
type EnsClient = PublicClient<Transport, ChainWithEns>;
const asEnsClient = (client: PublicClient): EnsClient => client as unknown as EnsClient;

/**
 * A view of `client` with CCIP-read off. The bound `readContract` and `call`
 * actions are dropped too: ensjs/viem's getAction() prefer them, and they
 * close over the original (CCIP-enabled) client, so a plain `ccipRead: false`
 * override would be ignored and an OffchainLookup could still reach an
 * owner-chosen gateway.
 */
function clientWithoutCcipRead(client: PublicClient): EnsClient {
  const view = { ...client, ccipRead: false } as Record<string, unknown>;
  delete view.readContract;
  delete view.call;
  return view as unknown as EnsClient;
}

/** viem's readContract action, with the result typed by the caller. */
async function read<T>(client: PublicClient, parameters: ReadContractParameters): Promise<T> {
  return await client.readContract(parameters) as T;
}

export class BlockchainService {
  private clients: Map<NetworkName, PublicClient> = new Map();
  private fallbackClients: Map<NetworkName, PublicClient[]> = new Map();

  constructor(private env: {
    MAINNET_RPC_URL: string;
    SEPOLIA_RPC_URL: string;
    MAINNET_FALLBACK_RPC_1?: string;
    MAINNET_FALLBACK_RPC_2?: string;
    MAINNET_FALLBACK_RPC_3?: string;
    SEPOLIA_FALLBACK_RPC_1?: string;
    SEPOLIA_FALLBACK_RPC_2?: string;
  }) {
    this.initializeClients();
  }

  // Build primary + fallback clients for every network in the central registry.
  private initializeClients(): void {
    for (const network of SUPPORTED_NETWORKS) {
      const def = NETWORKS[network];

      const envFallbacks = def.fallbackRpcEnvKeys
        .map((key) => this.env[key])
        .filter(Boolean) as string[];
      // Fall back to the registry's public defaults only when none are configured.
      const fallbackUrls = envFallbacks.length > 0 ? envFallbacks : [...def.defaultFallbackRpcs];

      // One attempt per client: the next client in the chain is the retry.
      // viem also retries timeouts, so the old primary (8s, retryCount 2) alone
      // could hang for ~25s of the 30s request timeout before any fallback was
      // tried (WEB-1552). Only the last client, with nothing left to fail over
      // to, keeps one retry for transient errors (429/5xx). deadlineFetch aborts
      // every RPC fetch at the request's deadline.
      this.clients.set(network, createPublicClient({
        chain: def.chain as EnsChain,
        // CCIP-read gateway URLs come from resolver contracts anyone can deploy,
        // and the transport bounds how many lookups they can chain.
        ccipRead: { request: guardedCcipRequest },
        transport: ccipBudgetedHttp(this.env[def.rpcUrlEnvKey], {
          timeout: RPC_TIMEOUT_MS,
          retryCount: fallbackUrls.length === 0 ? 1 : 0,
          retryDelay: 500,
          fetchFn: deadlineFetch,
        }),
      }));

      this.fallbackClients.set(network, fallbackUrls.map((url, i) =>
        createPublicClient({
          chain: def.chain as EnsChain,
          ccipRead: { request: guardedCcipRequest },
          transport: ccipBudgetedHttp(url, {
            timeout: RPC_TIMEOUT_MS,
            retryCount: i === fallbackUrls.length - 1 ? 1 : 0,
            fetchFn: deadlineFetch,
          }),
        })
      ));
    }
  }

  // Get primary client for network
  getClient(network: NetworkName): PublicClient {
    const client = this.clients.get(network);
    if (!client) {
      throw new Error(`No client configured for network: ${network}`);
    }
    return client;
  }

  // Get all clients (primary + fallbacks) for network
  getAllClients(network: NetworkName): PublicClient[] {
    const primary = this.clients.get(network);
    const fallbacks = this.fallbackClients.get(network) || [];
    return primary ? [primary, ...fallbacks] : fallbacks;
  }

  // Execute call with automatic fallback. Inside a request, no client is tried
  // once the request's deadline is (nearly) spent, and each attempt is raced
  // against what is left of it: viem takes no per-call AbortSignal, and an
  // attempt can also wait on CCIP-read gateways. Both end in
  // RequestDeadlineError (an UpstreamError).
  //
  // Pass `markEndpointFailures` only for reads that run entirely in ENS's own
  // contracts (v1 registry, .eth registrar, NameWrapper, v2 root and .eth
  // registries, the UR's ROOT_REGISTRY). A resolver or a subregistry is chosen
  // by the name's owner and can burn gas until eth_call times out on a healthy
  // endpoint; marking it then would fail every other name's reads in the
  // request.
  async executeWithFallback<T>(
    network: NetworkName,
    operation: (client: PublicClient) => Promise<T>,
    { markEndpointFailures = false }: { markEndpointFailures?: boolean } = {},
  ): Promise<{ result: T; usedFallback: boolean }> {
    const clients = this.getAllClients(network);
    let lastError: Error | null = null;
    let skippedFailure: Error | undefined;

    for (let i = 0; i < clients.length; i++) {
      const client = clients[i];
      const isUsingFallback = i > 0;
      // An endpoint that already timed out or was unreachable in this request
      // is skipped by every read, so a hung primary costs one attempt per
      // request, not one per read. Keyed by URL, so a URL configured twice is
      // one endpoint; the URL may carry an API key, so the key is never logged.
      const url: unknown = client.transport.url;
      const endpoint = typeof url === 'string' ? `rpc:${url}` : `rpc:${network}:${i}`;
      const failure = endpointFailure(endpoint);
      if (failure) {
        skippedFailure = failure;
        continue;
      }

      const endAttempt = beginRpcAttempt();
      try {
        const what = `RPC client ${i} for ${network}`;
        const timeLeft = timeLeftForAttempt(what, lastError ?? undefined);
        const result = await raceRequestDeadline(operation(client), timeLeft, what);
        endAttempt();
        return { result, usedFallback: isUsingFallback };
      } catch (error) {
        // Only an attempt that cannot have waited in the connection queue can
        // blame the endpoint for a timeout (see beginRpcAttempt).
        const unqueued = endAttempt();
        if (error instanceof RequestDeadlineError) throw error;
        lastError = error as Error;
        if (markEndpointFailures && unqueued && isTransportFailure(error)) markEndpointFailed(endpoint, lastError);
        console.warn(`Client ${i} failed for ${network}:`, error);

        // If this is not the last client, continue to next
        if (i < clients.length - 1) {
          continue;
        }
      }
    }

    if (!lastError) {
      throw new UpstreamError(`All RPC clients for ${network} already failed in this request`, {
        cause: skippedFailure,
      });
    }

    // All clients failed — this IS the upstream-unreadable verdict, so type it:
    // every consumer (resolver walks, fallback tiers, expiry checks) keys its
    // outage-vs-miss decisions on `instanceof UpstreamError`.
    throw new UpstreamError(
      `All RPC clients failed for ${network}. Last error: ${lastError?.message}`,
      { cause: lastError ?? undefined }
    );
  }

  // Health check for blockchain connectivity
  async healthCheck(): Promise<{
    mainnet: { primary: boolean; fallbacks: boolean[] };
    sepolia: { primary: boolean; fallbacks: boolean[] };
  }> {
    const checkClient = async (client: PublicClient): Promise<boolean> => {
      try {
        await client.getBlockNumber();
        return true;
      } catch (error) {
        return false;
      }
    };

    const [mainnetResults, sepoliaResults] = await Promise.all([
      Promise.all([
        checkClient(this.clients.get('mainnet')!),
        ...(this.fallbackClients.get('mainnet') || []).map(checkClient),
      ]),
      Promise.all([
        checkClient(this.clients.get('sepolia')!),
        ...(this.fallbackClients.get('sepolia') || []).map(checkClient),
      ]),
    ]);

    return {
      mainnet: {
        primary: mainnetResults[0],
        fallbacks: mainnetResults.slice(1),
      },
      sepolia: {
        primary: sepoliaResults[0],
        fallbacks: sepoliaResults.slice(1),
      },
    };
  }

  // ── ENS v2 live-registry discovery ────────────────────────────────────────
  //
  // The v2 registries move between (unannounced) redeployments; the ONLY stable
  // address is the UpgradableUniversalResolverProxy vanity anchor. Discover the
  // live root/eth registries through it (UR.ROOT_REGISTRY() →
  // root.getSubregistry('eth')), cache per isolate with a TTL, and fall back to
  // the last-known configured addresses when discovery fails. `urServesV2`
  // records whether the proxy answered ROOT_REGISTRY(): until its upgrade it
  // runs the v1 UR, whose findResolver would silently walk only the v1 registry.
  private v2RegistryCache: Map<NetworkName, { root: `0x${string}`; eth: `0x${string}`; fetchedAt: number; urServesV2: boolean }> = new Map();
  private static readonly V2_REGISTRY_TTL_MS = 10 * 60 * 1000; // 10 minutes

  /** Whether ENS v2 is configured (deployed) on this network. A network with
   *  only placeholder strings has every v2 path disabled. */
  isV2Configured(network: NetworkName): boolean {
    return ENS_V2_CONTRACTS[network].universalResolver.startsWith('0x')
      || ENS_V2_CONTRACTS[network].ethRegistry.startsWith('0x');
  }

  /** Live root + eth registry addresses (discovered via the UR anchor, cached),
   *  or the configured last-known addresses when discovery is unavailable.
   *  Returns null when v2 isn't configured on the network at all. */
  async getV2Registries(network: NetworkName): Promise<{ root: `0x${string}`; eth: `0x${string}` } | null> {
    const v2 = ENS_V2_CONTRACTS[network];
    if (!this.isV2Configured(network)) return null;

    const cached = this.v2RegistryCache.get(network);
    if (cached && Date.now() - cached.fetchedAt < BlockchainService.V2_REGISTRY_TTL_MS) {
      return { root: cached.root, eth: cached.eth };
    }

    if (v2.universalResolver.startsWith('0x')) {
      try {
        const { result } = await this.executeWithFallback(network, async (client) => {
          // A revert is the proxy's answer, not an endpoint failure: it doesn't
          // serve v2 (yet). Returned rather than thrown so the fallbacks don't
          // ask again and a later endpoint's error can't hide it.
          let root: `0x${string}`;
          try {
            root = await read<`0x${string}`>(client, {
              address: v2.universalResolver as `0x${string}`,
              abi: UNIVERSAL_RESOLVER_ROOT_REGISTRY_ABI,
              functionName: 'ROOT_REGISTRY',
            });
          } catch (error) {
            if (isRevert(error)) return null;
            throw error;
          }
          const eth = await getNameRegistryAddress(asEnsClient(client), { registryAddress: root, label: 'eth' });
          return { root, eth: eth as `0x${string}` };
        }, { markEndpointFailures: true });
        if (result === null) {
          // Cache that for the TTL so every read doesn't re-probe, and keep the
          // registries from the last discovery or config.
          const known = cached ?? (v2.rootRegistry.startsWith('0x') && v2.ethRegistry.startsWith('0x')
            ? { root: v2.rootRegistry as `0x${string}`, eth: v2.ethRegistry as `0x${string}` }
            : null);
          if (known) {
            console.warn(`[v2] UR ${v2.universalResolver} does not serve v2 on ${network} (ROOT_REGISTRY reverts) — using configured registries`);
            this.v2RegistryCache.set(network, { root: known.root, eth: known.eth, fetchedAt: Date.now(), urServesV2: false });
            return { root: known.root, eth: known.eth };
          }
        } else if (!isEmptyAddress(result.eth)) {
          this.v2RegistryCache.set(network, { ...result, fetchedAt: Date.now(), urServesV2: true });
          const known = v2.ethRegistry.toLowerCase();
          if (result.eth.toLowerCase() !== known) {
            console.warn(`[v2] live eth registry ${result.eth} differs from the configured ${v2.ethRegistry} on ${network} — using live (update @ensdomains/ensjs)`);
          }
          return result;
        }
      } catch (error) {
        console.warn(`[v2] registry discovery via UR failed on ${network}:`, error);
      }
    }

    // Discovery unavailable: prefer the most recent successful discovery even
    // past its TTL — the configured addresses rot silently across redeploys,
    // while an expired cache entry was verifiably live more recently. (A dead
    // post-redeploy registry still answers reads with AVAILABLE, so falling back
    // to stale config would misclassify live v2 names instead of erroring.)
    if (cached) {
      return { root: cached.root, eth: cached.eth };
    }

    // Last-known configured addresses (also the path when only registries are
    // configured without a UR).
    if (v2.rootRegistry.startsWith('0x') && v2.ethRegistry.startsWith('0x')) {
      return { root: v2.rootRegistry as `0x${string}`, eth: v2.ethRegistry as `0x${string}` };
    }
    return null;
  }

  /** The configured UR proxy, once it has answered ROOT_REGISTRY() (it serves
   *  v2); null otherwise, so callers walk the v2 registries themselves. */
  private async getV2UniversalResolver(network: NetworkName): Promise<`0x${string}` | null> {
    await this.getV2Registries(network);
    return this.v2RegistryCache.get(network)?.urServesV2
      ? ENS_V2_CONTRACTS[network].universalResolver as `0x${string}`
      : null;
  }

  /**
   * The canonical name of the v2 registry at `registry`, from the
   * UniversalHelper's findCanonicalName (contracts-v2 LibRegistry): it walks up
   * by the registry's own getParent() and accepts each step only if the
   * parent's getSubregistry(label) points back at the registry, up to the root
   * registry. '' for the root itself. Null when the registry has no canonical
   * name (no parent, a parent that does not point back, a registry moved away),
   * when the call reverts (not a registry), or when the helper is not
   * configured on the network.
   *
   * Several names can point their subregistry at one registry, so only this
   * two-way check says which name a registry serves; the indexer's name for a
   * registry is whichever name pointed at it first. Throws UpstreamError when
   * the chain cannot be read. The walk calls registries the names chose, so it
   * never marks an endpoint.
   */
  async findCanonicalRegistryName(network: NetworkName, registry: string): Promise<string | null> {
    const helper = ENS_V2_CONTRACTS[network].universalHelper;
    if (!helper.startsWith('0x')) return null;
    const { result } = await this.executeWithFallback(network, async (client) => {
      try {
        return await read<`0x${string}`>(client, {
          address: helper as `0x${string}`,
          abi: UNIVERSAL_HELPER_CANONICAL_NAME_ABI,
          functionName: 'findCanonicalName',
          args: [registry as `0x${string}`],
        });
      } catch (error) {
        // A revert is the helper's answer (the address is not a registry), not
        // an endpoint failure.
        if (isRevert(error)) return null;
        throw error;
      }
    });
    return result ? dnsDecodeName(result) : null;
  }

  // Check ENS v2 migration status via ETHRegistry.getStatus()
  // (IPermissionedRegistry.Status: AVAILABLE=0, RESERVED=1, REGISTERED=2).
  // AVAILABLE and RESERVED both count as unmigrated — RESERVED is a pre-seeded
  // placeholder that still resolves via v1 (see src/utils/migration.ts). Only
  // REGISTERED(2) means the name actually lives on v2.
  //
  // The ETHRegistry keys .eth 2LD labels: for `sub.foo.eth` the relevant entry is
  // `foo` (a subname's migration state follows its 2LD — see eth2ldLabel). Names
  // outside .eth have no ETHRegistry entry → unmigrated.
  //
  // Error contract: THROWS UpstreamError when the chain cannot be read (all RPCs
  // failed) — callers must decide their own safe degradation instead of this
  // function silently coercing an outage to `unmigrated`.
  async isUnmigratedName(network: NetworkName, name: string): Promise<boolean> {
    const registries = await this.getV2Registries(network);
    // v2 not deployed on this network (placeholders) → everything is v1.
    if (!registries) return true;

    // labelhash is case-sensitive but ENS names are not: hash the canonical label,
    // like the UR paths below — a raw mixed-case label would read the wrong slot
    // and misclassify a live v2 name as unmigrated.
    const label = eth2ldLabel(canonicalizeName(name));
    if (!label) return true; // non-.eth (or bare "eth") — no ETHRegistry entry

    try {
      const { result: status } = await this.executeWithFallback(network, async (client) => {
        return await read<number>(client, {
          address: registries.eth,
          abi: permissionedRegistryGetStatusSnippet,
          functionName: 'getStatus',
          args: [BigInt(labelhash(label))],
        });
      }, { markEndpointFailures: true });
      // Only REGISTERED(2) is truly on v2; AVAILABLE(0)/RESERVED(1) → unmigrated.
      return Number(status) !== 2;
    } catch (error) {
      throw new UpstreamError(`v2 migration check failed for ${name} on ${network}`, { cause: error });
    }
  }

  // Read a name's v2 registration (status + expiry + owner) from the live
  // ETHRegistry. The v2 expiry is authoritative for v2 names: a name can be live
  // on v2 while its old v1 registration has lapsed (e.g. fox.eth on sepolia).
  //
  // Returns null when v2 doesn't apply (not deployed on the network, or the name
  // has no ETHRegistry entry — non-.eth / bare "eth"). THROWS UpstreamError when
  // the chain cannot be read, so an RPC outage is never mistaken for
  // "not on v2" (which could otherwise 410 a live name off its lapsed v1 expiry).
  async getV2Registration(
    network: NetworkName,
    name: string,
  ): Promise<{ status: number; expiry: bigint; owner: string } | null> {
    const registries = await this.getV2Registries(network);
    if (!registries) return null;

    // Canonical label — same case-sensitivity constraint as isUnmigratedName.
    const label = eth2ldLabel(canonicalizeName(name));
    if (!label) return null;

    try {
      // Single getState() call returns status + expiry + owner together (vs
      // separate round-trips) — this is on the per-request hot path. `anyId`
      // accepts the raw labelhash (the registry canonicalizes internally;
      // verified against the live sepolia deployment).
      const { result: state } = await this.executeWithFallback(network, async (client) => {
        return await read<{ status: number; expiry: bigint; latestOwner: string }>(client, {
          address: registries.eth,
          abi: permissionedRegistryGetStateSnippet,
          functionName: 'getState',
          args: [BigInt(labelhash(label))],
        });
      }, { markEndpointFailures: true });
      return { status: Number(state.status), expiry: state.expiry, owner: state.latestOwner };
    } catch (error) {
      throw new UpstreamError(`v2 registration read failed for ${name} on ${network}`, { cause: error });
    }
  }

  /**
   * On-chain v2 record for the fallback tier (used when the indexers are down):
   * owner (any depth, via UniversalHelper.findExactOwner over the DNS-encoded name), resolver (via
   * getResolverV2), and — for .eth 2LDs — status/expiry from the ETHRegistry.
   * Returns null when the name is not REGISTERED on v2 (then the v1 registry is
   * authoritative). Throws UpstreamError when the chain cannot be read.
   */
  async getV2NameRecord(
    network: NetworkName,
    name: string,
  ): Promise<{ owner: string; resolver: string; expiry: bigint | null; status: number } | null> {
    const registration = await this.getV2Registration(network, name);
    // Not on v2 (or v2 not applicable): AVAILABLE(0)/RESERVED(1) are still
    // v1-authoritative — see src/utils/migration.ts.
    if (!registration || registration.status !== 2) return null;

    const is2ld = name.split('.').length === 2;
    let owner = registration.owner;
    if (!is2ld) {
      // Subname: the 2LD's registry entry doesn't own it — resolve the actual
      // owner through the UniversalHelper's name-level walk. The walk runs
      // through subregistries the name chooses, so it never marks an endpoint.
      if (ENS_V2_CONTRACTS[network].universalHelper.startsWith('0x')) {
        const { result } = await this.executeWithFallback(network, (client) =>
          ensGetOwnerV2(asEnsClient(client), { name: canonicalizeName(name) }),
        );
        owner = result;
      }
    }

    const resolver = await this.getResolverV2(network, name);
    return {
      owner,
      resolver,
      // Per-label expiry below the 2LD lives in the sub-registries; only the 2LD
      // expiry is surfaced here (subname expiry → null, callers must not 410 on it).
      expiry: is2ld ? registration.expiry : null,
      status: registration.status,
    };
  }

  // Owner directly from the v1 registry (the node's owner, which is the
  // NameWrapper contract for a wrapped name — callers read the wrapper's own
  // data for the effective owner).
  async getOwner(network: NetworkName, node: string): Promise<string> {
    return this.executeWithFallback(network, (client) => read<string>(client, {
      address: CONTRACTS[network].registry as `0x${string}`,
      abi: registryOwnerSnippet,
      functionName: 'owner',
      args: [node as `0x${string}`],
    }), { markEndpointFailures: true }).then(({ result }) => result);
  }

  /**
   * NameWrapper data for a wrapped name: the effective owner (the wrapped
   * token's owner), the raw fuses value, and the wrapper expiry in unix
   * seconds (ensjs reports milliseconds). Null when the name is not wrapped.
   * The NameWrapper is ENS's own contract, so a failure can mark the endpoint.
   */
  async getWrapperData(
    network: NetworkName,
    name: string,
  ): Promise<{ owner: string; fuses: number; expiry: bigint } | null> {
    const { result } = await this.executeWithFallback(
      network,
      // ensjs hashes the name as given; canonicalize for the case-insensitive ledger.
      (client) => ensGetWrapperData(asEnsClient(client), { name: canonicalizeName(name) }),
      { markEndpointFailures: true },
    );
    if (!result) return null;
    return {
      owner: result.owner,
      fuses: result.fuses.value,
      expiry: result.expiry !== null ? result.expiry / 1000n : 0n,
    };
  }

  // Resolver address for a name: the UniversalResolver's findResolver when the
  // configured proxy serves v2 (wildcard-aware; composite resolvers unwrapped,
  // which is also how an unmigrated v1 name is answered). While the proxy is
  // still the v1 UR (ROOT_REGISTRY reverts), fall back to the v1 registry for
  // unmigrated names and the manual registry walk for v2 names.
  //
  // findResolver is a pure on-chain walk, but unwrapping a composite resolver
  // probes supportsInterface on the resolver the name's owner chose (WEB-1552).
  // CCIP-read stays off for this call so an OffchainLookup answer there cannot
  // send the request to an owner-chosen gateway; ensjs then treats the probe as
  // "not composite" and returns the resolver as-is.
  async getResolverV2(network: NetworkName, name: string): Promise<string> {
    // ensjs hashes/looks up the name as given; ENS names are case-insensitive.
    const canonical = canonicalizeName(name);
    const ur = await this.getV2UniversalResolver(network);
    if (ur) {
      try {
        const { result } = await this.executeWithFallback(network, (client) =>
          ensGetResolver(clientWithoutCcipRead(client), { name: canonical }),
        );
        return result ?? ZERO_ADDRESS;
      } catch (error) {
        console.warn(`UniversalResolver findResolver failed for ${name}, falling back to traversal:`, error);
      }
    }

    // Case 1: Unmigrated — the v1 registry is authoritative.
    if (await this.isUnmigratedName(network, canonical)) {
      return this.getResolver(network, namehash(canonical));
    }
    // Case 2: On v2 — walk the registries (wildcard-aware at each label).
    return this.getResolverHierarchical(network, canonical);
  }

  // ENS v2: Hierarchical resolver lookup (for v2 registries). Walks label-by-label
  // from the live root registry (discovered via the UR anchor when available).
  // Below .eth the registries are the name's choice, so the walk never marks
  // an endpoint.
  async getResolverHierarchical(network: NetworkName, name: string): Promise<string> {
    const registries = await this.getV2Registries(network);
    // v2 not configured on this network (placeholders) — nothing to walk.
    if (!registries) return ZERO_ADDRESS;

    const labels = name.split('.').reverse(); // ['eth', 'bar', 'foo']

    let currentRegistry = registries.root;
    let resolverAddress: string = ZERO_ADDRESS;

    for (const label of labels) {
      try {
        const { result } = await this.executeWithFallback(network, async (client) => {
          const [subregistry, resolver] = await Promise.all([
            getNameRegistryAddress(asEnsClient(client), { registryAddress: currentRegistry as `0x${string}`, label }),
            read<string>(client, {
              address: currentRegistry as `0x${string}`,
              abi: permissionedRegistryGetResolverSnippet,
              functionName: 'getResolver',
              args: [label],
            }),
          ]);
          return { subregistry, resolver };
        });

        if (result.resolver !== ZERO_ADDRESS) {
          resolverAddress = result.resolver; // Most specific wins
        }

        // If no subregistry, we're done (wildcard case)
        if (result.subregistry === ZERO_ADDRESS) {
          break;
        }

        currentRegistry = result.subregistry as `0x${string}`;
      } catch (error) {
        // executeWithFallback exhausted every RPC for this read. Returning a
        // zero/partial resolver here would violate the module's error contract
        // (outage must never be coerced to empty state) — let callers degrade.
        throw new UpstreamError(
          `v2 registry walk failed at label "${label}" for ${name} on ${network}`,
          { cause: error },
        );
      }
    }

    return resolverAddress;
  }

  // Resolver address from the v1 registry (unmigrated names).
  async getResolver(network: NetworkName, node: string): Promise<string> {
    return this.executeWithFallback(network, (client) => read<string>(client, {
      address: CONTRACTS[network].registry as `0x${string}`,
      abi: registryResolverSnippet,
      functionName: 'resolver',
      args: [node as `0x${string}`],
    }), { markEndpointFailures: true }).then(({ result }) => result);
  }

  // Expiry for a .eth 2LD from the BaseRegistrar (unix seconds; 0n = no such
  // registration). THROWS UpstreamError when the chain cannot be read — both
  // callers deliberately degrade at their own level (resolveFromNetwork drops
  // just the expiry field; checkExpiry fails open), so an outage is a visible
  // per-caller decision rather than being coerced to "no expiry" here.
  async getExpiry(network: NetworkName, labelhashValue: string): Promise<bigint> {
    return this.executeWithFallback(network, (client) => read<bigint>(client, {
      address: CONTRACTS[network].registrar as `0x${string}`,
      abi: baseRegistrarNameExpiresSnippet,
      functionName: 'nameExpires',
      args: [BigInt(labelhashValue)],
    }), { markEndpointFailures: true }).then(({ result }) => result);
  }

  // Get network configuration
  getNetworkConfig(network: NetworkName): NetworkConfig {
    // Ensure network is supported
    if (!(network in CONTRACTS)) {
      throw new Error(`Unsupported network for configuration: ${network}`);
    }

    const contracts = CONTRACTS[network];

    return {
      name: network,
      rpcUrl: this.env[NETWORKS[network].rpcUrlEnvKey],
      contracts: {
        registry: contracts.registry,
        registrar: contracts.registrar,
        nameWrapper: contracts.nameWrapper,
      },
    };
  }
}
