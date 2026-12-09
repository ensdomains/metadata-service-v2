import { describe, it, expect } from 'vitest';
import { NETWORKS } from '../src/config/networks';

// Pins the Sepolia v2 config to the deployed addresses, so a typo in
// networks.ts fails here instead of passing every test that reads NETWORKS.
// Source: contracts-v2 contracts/deployments/sepolia/addresses.md @ a42d8f2
// (2026-12-07 deployment). Update both together on the next redeploy.
const DEPLOYED = {
  rootRegistry: '0x256e2630f8d137066320be9c5cd8fa9766e428f0',
  ethRegistry: '0x8883ad83d864b980e4e59616064435a3e4e13da0',
  migrationContract: '0x9d922711a70a824c56aeebf23cee08b016779d7f', // LockedMigrationController
  resolver: '0x744da9061f3bfb2e4fbfbc76d312b590126b471c', // PublicResolverV2
  universalResolver: '0xeeeeeeee14d718c2b47d9923deab1335e144eeee', // UpgradableUniversalResolverProxy
  universalHelper: '0x11965c28990f0004ee4bc83a00421bd6e1b8e4f1',
} as const;

describe('Sepolia v2 contract config', () => {
  it.each(Object.entries(DEPLOYED))('%s matches the deployment', (key, address) => {
    const configured = NETWORKS.sepolia.v2[key as keyof typeof DEPLOYED];
    expect(configured.toLowerCase()).toBe(address);
  });
});
