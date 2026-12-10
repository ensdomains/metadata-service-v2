// ─────────────────────────────────────────────────────────────────────────────
// Single source of truth for supported networks.
//
// ENS contract addresses come from @ensdomains/ensjs (addEnsContracts): it
// tracks the deployments, including the v2 registries that move between
// redeployments. Nothing here hardcodes an address.
//
// To add a new network: add an entry to NETWORKS below, add its env-binding keys
// to the Env interface (src/index.ts) + BlockchainEnvironment (services/metadata.ts)
// + the *EnvKey unions in this file, and that's it — `NetworkName`,
// `SUPPORTED_NETWORKS`, RPC/indexer wiring, viem clients, and contract lookups
// all derive from here.
// ─────────────────────────────────────────────────────────────────────────────
import { addEnsContracts } from '@ensdomains/ensjs';
import type { ChainWithEns } from '@ensdomains/ensjs/chain';
import { mainnet, sepolia } from 'viem/chains';

// Env-binding key names, kept as literal unions so `env[key]` stays type-safe.
type RpcUrlEnvKey = 'MAINNET_RPC_URL' | 'SEPOLIA_RPC_URL';
type IndexerUrlEnvKey =
  | 'ENSNODE_MAINNET_V1_URL'
  | 'ENSNODE_MAINNET_V2_URL'
  | 'ENSNODE_SEPOLIA_V2_URL'
  | 'ENSNODE_SEPOLIA_V1_URL';
type FallbackRpcEnvKey =
  | 'MAINNET_FALLBACK_RPC_1'
  | 'MAINNET_FALLBACK_RPC_2'
  | 'MAINNET_FALLBACK_RPC_3'
  | 'SEPOLIA_FALLBACK_RPC_1'
  | 'SEPOLIA_FALLBACK_RPC_2';

/** A viem chain carrying the ENS contract addresses (ensjs's ChainWithEns). */
export type EnsChain = ChainWithEns;

/**
 * ENS v1 (legacy) contracts — for unmigrated names. Derived from the ensjs
 * chain so the service and the library can never disagree.
 */
export interface V1Contracts {
  registry: string;
  registrar: string;
  nameWrapper: string;
  resolver: string;
}

/**
 * ENS v2 contracts. Addresses mirror the ensjs chain: `ethRegistry` is ensjs's
 * `ensRegistry`, `rootRegistry` its `ensRootRegistry`. Discovery via the UR
 * anchor (blockchain.ts) supersedes them at runtime, so these are last-known
 * fallbacks after a redeploy the installed ensjs release predates.
 */
export interface V2Contracts {
  rootRegistry: string;
  ethRegistry: string;
  /**
   * LockedMigrationController from the ensjs deployment graph. No runtime
   * consumer (src/utils/migration.ts handles migration), kept for the config
   * pin test.
   */
  migrationContract: string;
  resolver: string;
  /**
   * UniversalResolverV2 (ENSv2). Used for on-chain resolver lookup via
   * `findResolver` (and resolve/reverse).
   */
  universalResolver: string;
  /**
   * UniversalHelper: the registry-walking views the UR dropped (it kept only
   * `findResolver`). Used for the subname owner lookup via `findExactOwner`.
   */
  universalHelper: string;
}

export interface NetworkDefinition {
  chain: EnsChain;
  /** Primary indexer query dialect: mainnet → ENSNode subgraph (v1); sepolia → zigens (v2). */
  indexerV2ApiVersion: 'v1' | 'v2';
  rpcUrlEnvKey: RpcUrlEnvKey;
  indexerV2UrlEnvKey: IndexerUrlEnvKey;
  /**
   * Optional secondary v1 indexer (ENSNode subgraph) for networks whose primary
   * indexer is v2-only (zigens has no v1 data). Resolution order is v2 → v1 →
   * on-chain, so v1-only names on a v2 network still resolve via the indexer.
   */
  indexerV1UrlEnvKey?: IndexerUrlEnvKey;
  /**
   * Launch-day upgrade switch for networks whose static config is still v1.
   * When the env var named here is SET (non-blank), resolveIndexerConfig flips
   * this network to the two-tier v2 shape at runtime: that URL becomes the
   * primary indexer in the v2 (zigens) dialect, and the pre-upgrade primary
   * (`indexerV2UrlEnvKey`, a v1 subgraph) demotes to the v1 secondary tier —
   * mirroring sepolia. Unset ⇒ behavior is byte-identical to the static config,
   * so the var can ship ahead of the indexer going live.
   */
  v2IndexerUpgradeEnvKey?: IndexerUrlEnvKey;
  fallbackRpcEnvKeys: readonly FallbackRpcEnvKey[];
  /** Used only when no fallback env vars are set. */
  defaultFallbackRpcs: readonly string[];
  contracts: V1Contracts;
  v2: V2Contracts;
}

/** The ensjs chain for a viem chain, narrowed to the two supported L1s. */
function ensChain(network: 'mainnet' | 'sepolia'): EnsChain {
  return addEnsContracts(network === 'mainnet' ? mainnet : sepolia) as EnsChain;
}

// Address comparisons (a request's contract address against the configured one,
// a live registry against the configured one) are case-insensitive, and the
// service has always kept its config lowercase; ensjs returns checksummed
// addresses.
const lower = (address: string): string => address.toLowerCase();

/** The v1 contract addresses the service reads, from the ensjs chain. */
function v1Contracts(chain: EnsChain): V1Contracts {
  return {
    registry: lower(chain.contracts.ensLegacyRegistry.address),
    registrar: lower(chain.contracts.ensBaseRegistrarImplementation.address),
    nameWrapper: lower(chain.contracts.ensNameWrapper.address),
    resolver: lower(chain.contracts.ensPublicResolver.address),
  };
}

/** The v2 contract addresses the service reads, from the ensjs chain. */
function v2Contracts(chain: EnsChain): V2Contracts {
  return {
    rootRegistry: lower(chain.contracts.ensRootRegistry.address),
    ethRegistry: lower(chain.contracts.ensRegistry.address),
    migrationContract: lower(chain.contracts.ensLockedMigrationController.address),
    resolver: lower(chain.contracts.ensPublicResolverV2.address),
    universalResolver: lower(chain.contracts.ensUniversalResolver.address),
    universalHelper: lower(chain.contracts.ensUniversalHelper.address),
  };
}

const mainnetChain = ensChain('mainnet');
const sepoliaChain = ensChain('sepolia');

export const NETWORKS = {
  mainnet: {
    chain: mainnetChain,
    indexerV2ApiVersion: 'v1',
    rpcUrlEnvKey: 'MAINNET_RPC_URL',
    indexerV2UrlEnvKey: 'ENSNODE_MAINNET_V1_URL',
    indexerV1UrlEnvKey: undefined, // mainnet's primary indexer is already v1 (no v2 deployed)
    // Mainnet v2 indexer launch = set ENSNODE_MAINNET_V2_URL (wrangler.toml [vars]):
    // it becomes the v2-dialect primary and ENSNODE_MAINNET_V1_URL demotes to the v1
    // secondary.
    v2IndexerUpgradeEnvKey: 'ENSNODE_MAINNET_V2_URL',
    fallbackRpcEnvKeys: ['MAINNET_FALLBACK_RPC_1', 'MAINNET_FALLBACK_RPC_2', 'MAINNET_FALLBACK_RPC_3'],
    defaultFallbackRpcs: ['https://ethereum.publicnode.com', 'https://rpc.ankr.com/eth', 'https://cloudflare-eth.com'],
    contracts: v1Contracts(mainnetChain),
    // The mainnet UR proxy still runs the v1 UniversalResolver until the DAO
    // proposal upgrades it: ROOT_REGISTRY() reverts until then, so
    // BlockchainService walks the registries itself and switches over on its
    // own once the probe answers.
    v2: v2Contracts(mainnetChain),
  },
  sepolia: {
    chain: sepoliaChain,
    indexerV2ApiVersion: 'v2',
    rpcUrlEnvKey: 'SEPOLIA_RPC_URL',
    indexerV2UrlEnvKey: 'ENSNODE_SEPOLIA_V2_URL',          // v2: zigens (graphql.ens.dev)
    indexerV1UrlEnvKey: 'ENSNODE_SEPOLIA_V1_URL',     // v1: ENSNode sepolia subgraph
    fallbackRpcEnvKeys: ['SEPOLIA_FALLBACK_RPC_1', 'SEPOLIA_FALLBACK_RPC_2'],
    defaultFallbackRpcs: [],
    contracts: v1Contracts(sepoliaChain),
    // Sepolia's v2 stack is redeployed without notice. These are the addresses
    // in the installed ensjs release; runtime UR discovery is authoritative.
    v2: v2Contracts(sepoliaChain),
  },
} satisfies Record<string, NetworkDefinition>;

export type NetworkName = keyof typeof NETWORKS;

export const SUPPORTED_NETWORKS = Object.keys(NETWORKS) as NetworkName[];

/** Runtime guard / narrowing for untrusted input (path params, request bodies). */
export function isNetworkName(value: unknown): value is NetworkName {
  return typeof value === 'string' && value in NETWORKS;
}

/** The env slice resolveIndexerConfig reads (the worker Env satisfies it structurally). */
export type IndexerEnv = { [K in IndexerUrlEnvKey]?: string };

export interface ResolvedIndexerConfig {
  indexerV2Endpoint: string;
  indexerV2ApiVersion: 'v1' | 'v2';
  indexerV1Endpoint?: string;
}

/**
 * Resolve a network's indexer wiring from the static definition + live env.
 * Single source for BOTH service construction and the webhook's v2-event
 * network targeting, so they can't drift. Normally a straight read of the
 * definition; the exception is the launch-day upgrade (`v2IndexerUpgradeEnvKey`
 * set and non-blank), which flips the network to v2-primary + v1-secondary —
 * see the field's doc comment.
 */
export function resolveIndexerConfig(network: NetworkName, env: IndexerEnv): ResolvedIndexerConfig {
  const def: NetworkDefinition = NETWORKS[network];
  const upgradeUrl = def.v2IndexerUpgradeEnvKey ? env[def.v2IndexerUpgradeEnvKey]?.trim() : undefined;
  if (upgradeUrl) {
    return {
      indexerV2Endpoint: upgradeUrl,
      indexerV2ApiVersion: 'v2',
      // The pre-upgrade primary (v1 subgraph) becomes the v1 secondary, unless
      // the network already declared a dedicated one.
      indexerV1Endpoint: def.indexerV1UrlEnvKey ? env[def.indexerV1UrlEnvKey] : env[def.indexerV2UrlEnvKey],
    };
  }
  return {
    // Required binding — typed optional only through the IndexerEnv slice.
    indexerV2Endpoint: env[def.indexerV2UrlEnvKey] as string,
    indexerV2ApiVersion: def.indexerV2ApiVersion,
    indexerV1Endpoint: def.indexerV1UrlEnvKey ? env[def.indexerV1UrlEnvKey] : undefined,
  };
}
