import { ens_normalize as normalize } from "@adraffy/ens-normalize";
import { hexToBytes, keccak256, numberToHex, pad, toHex } from "viem";
import { packetToBytes, labelhash, namehash as namehashAsGiven } from "viem/ens";

// Type declaration for Intl.Segmenter
declare namespace Intl {
  class Segmenter {
    public segment: (name: string) => string;
  }
}

// Re-export library utilities (labelhash → viem, normalize → adraffy)
export { normalize, labelhash };

/**
 * namehash of the ENSIP-15-normalized name. viem's namehash hashes labels as
 * given; this one normalizes each label first (and throws on a label the
 * normalizer rejects), which is what makes isResolvableEnsName a 400 for such
 * names. Encoded labelhashes (`[<64 hex>]`) are passed through untouched:
 * they are the one label form the normalizer rejects but the chain accepts.
 */
export function namehash(name: string): `0x${string}` {
  if (!name) return namehashAsGiven(name);
  return namehashAsGiven(name.split(".").map(normalizeLabel).join("."));
}

const ENCODED_LABEL = /^\[[0-9a-fA-F]{64}\]$/;

function normalizeLabel(label: string): string {
  return ENCODED_LABEL.test(label) || !label ? label : normalize(label);
}

// Version enum
export enum Version {
  v1,
  v1w,
  v2,
}

// Character set types
export type CharacterSet = 'alphanumeric' | 'digit' | 'emoji' | 'letter' | 'mixed';
export const characterSet: { [key: string]: CharacterSet } = Object.freeze({
  ALPHANUMERIC: 'alphanumeric',
  DIGIT       : 'digit',
  EMOJI       : 'emoji',
  LETTER      : 'letter',
  MIXED       : 'mixed',
});

// ETH namehash constant
const ETH_NAMEHASH = '4f5b812789fc606be1b3b16908db13fc7a9adf7ca72641f84d75b47069d3d7f0';

// ETH namehash construction
export function constructEthNameHash(tokenId: string, version: Version): string {
  if (version > Version.v1) return tokenId;

  const label0x = pad(numberToHex(BigInt(tokenId)), { size: 32 }).replace('0x', '');
  const labels = [label0x, ETH_NAMEHASH];

  let node = '0000000000000000000000000000000000000000000000000000000000000000';
  for (let i = labels.length - 1; i >= 0; i--) {
    const labelSha = labels[i];
    const combined = node + labelSha;
    node = keccak256(`0x${combined}`).replace('0x', '');
  }
  return '0x' + node;
}

// Extract label from ENS name
export function getLabel(name: string): string {
  const parts = name.split(".");
  return parts[0];
}

// Get parent domain
export function getParent(name: string): string {
  const parts = name.split(".");
  if (parts.length <= 1) {
    return "";
  }
  return parts.slice(1).join(".");
}

// Check if name is .eth second-level domain
export function isEthDomain(name: string): boolean {
  const parts = name.split(".");
  return parts.length === 2 && parts[1] === "eth";
}

/**
 * The .eth second-level label that keys a name's entry in the v2 ETHRegistry,
 * or null when the name has no such entry (non-.eth names, or the bare "eth" TLD).
 * The ETHRegistry keys .eth 2LD labels ONLY, so for `sub.foo.eth` the relevant
 * label is `foo` (the subname's v2/migration state follows its 2LD: a migrated
 * 2LD's subtree lives in its v2 subregistries). Using the FIRST label here was a
 * real bug: `sub.foo.eth` would be classified by the status of the unrelated 2LD
 * `sub.eth`.
 */
export function eth2ldLabel(name: string): string | null {
  const parts = name.split(".");
  if (parts.length < 2 || parts[parts.length - 1] !== "eth") return null;
  return parts[parts.length - 2];
}

// Check if name is subdomain
export function isSubdomain(name: string): boolean {
  const parts = name.split(".");
  return parts.length > 2;
}

// Get domain level (eth = 1, subdomain.eth = 2, etc.)
export function getDomainLevel(name: string): number {
  return name.split(".").length;
}

// Convert token ID to proper hex format
export function tokenIdToHex(tokenId: string): `0x${string}` {
  if (tokenId.startsWith("0x")) {
    return tokenId as `0x${string}`;
  }

  // Convert from decimal to hex
  const hex = BigInt(tokenId).toString(16).padStart(64, "0");
  return `0x${hex}` as `0x${string}`;
}

// Canonical form of a v2 ETHRegistry tokenId: the labelhash with its low 32
// bits (the token-version counter) zeroed. Any version of a token maps to the
// same canonicalId, which is what the zigens `canonicalId` field stores.
export function canonicalTokenId(tokenId: string): `0x${string}` {
  const hex = tokenIdToHex(tokenId).toLowerCase();
  return `${hex.slice(0, -8)}00000000` as `0x${string}`;
}

// Determine if token ID represents v1 or v2 name
export function getTokenIdVersion(tokenId: string, name?: string): "v1" | "v2" {
  if (!name) {
    // Without name, we can't definitively determine version
    // Default to v2 for new service
    return "v2";
  }

  // For .eth domains, check if tokenId matches labelhash (v1) or namehash (v2)
  if (isEthDomain(name)) {
    const label = getLabel(name);
    const expectedLabelhash = labelhash(label);
    const expectedNamehash = namehash(name);

    const tokenIdHex = tokenIdToHex(tokenId);

    if (tokenIdHex === expectedLabelhash) {
      return "v1";
    } else if (tokenIdHex === expectedNamehash) {
      return "v2";
    }
  }

  // For subdomains, always v2
  if (isSubdomain(name)) {
    return "v2";
  }

  return "v2";
}

// Convert hex values to proper format
export function ensureHex(value: string | bigint): `0x${string}` {
  if (typeof value === "bigint") {
    return `0x${value.toString(16)}` as `0x${string}`;
  }

  if (value.startsWith("0x")) {
    return value as `0x${string}`;
  }

  return `0x${value}` as `0x${string}`;
}

// Address zero constant
const ZERO_ADDRESS =
  "0x0000000000000000000000000000000000000000" as const;

// Empty hash constant
const EMPTY_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

// Check if address is zero/empty
export function isEmptyAddress(address: string): boolean {
  return !address || address === ZERO_ADDRESS;
}

// Check if hash is zero/empty
export function isEmptyHash(hash: string): boolean {
  return !hash || hash === EMPTY_HASH;
}

// Max accepted ENS name length, in UTF-8 bytes (nameByteLength), not characters:
// a name keys the KV caches, whose keys are limited to 512 bytes, and the
// longest prefix + suffix (the card cache's) takes ~120 of them. Counting
// characters let a valid name of 159 CJK or 80 'क़' (which ENSIP-15 expands)
// characters build a key KV rejects (W8-CACHE-001). Also blocks cache-flooding
// via arbitrarily long names.
export const MAX_ENS_NAME_LENGTH = 255;

const utf8Encoder = new TextEncoder();

// A name's length as MAX_ENS_NAME_LENGTH counts it: UTF-8 bytes.
export function nameByteLength(name: string): number {
  return utf8Encoder.encode(name).length;
}

// Max accepted number of labels in a name. Real names are a few levels deep, so
// 32 is far above any legitimate use. Caps the per-label work of the name-taking
// routes (the registry-hierarchy blockchain tier resolves every ancestor level),
// which MAX_ENS_NAME_LENGTH alone leaves at up to 128 one-character labels.
export const MAX_NAME_LABELS = 32;

/**
 * Canonical form for service calls, cache keys, indexer queries, and
 * invalidation matching. Spellings that ENSIP-15 treats as one name (case,
 * full-width forms, ignored characters such as U+200B, emoji variation
 * selectors) MUST map to one identity, or a purge under one spelling leaves
 * another's entry stale (SEC-NAME-001). Each label is ENSIP-15 normalized; a
 * label the normalizer rejects (an encoded labelhash `[…]`, or a disallowed
 * character that isResolvableEnsName turns away) falls back to NFC + lower, so
 * this never throws.
 */
export function canonicalizeName(name: string): string {
  return name.split(".").map(canonicalizeLabel).join(".");
}

// Look a name up as given instead of by its canonical form. A token's name can
// be a case or ENSIP-15 variant of a registered name (the NameWrapper token of
// OpenSea.eth is not opensea.eth's), and such a token is its own node: its own
// record, expiry, cache entries and D1 row, all keyed on its namehash as given.
export interface AsGivenOption {
  asGiven?: boolean;
}

// The trailing AsGivenOption argument, passed only for a token's own name so
// canonical lookups keep their call shape.
export function asGivenArg(asGiven: boolean): [] | [AsGivenOption] {
  return asGiven ? [{ asGiven }] : [];
}

// The node a name hashes to as given (namehash above canonicalizes first).
export { namehashAsGiven };

function canonicalizeLabel(label: string): string {
  try {
    return normalize(label);
  } catch {
    return label.normalize("NFC").toLowerCase();
  }
}

/**
 * DNS wire-format encoding of an ENS name for UniversalResolverV2.findResolver/
 * resolve (length-prefixed labels + null root, e.g. "foo.eth" → 0x03666f6f0365746800).
 * Delegates to viem's `packetToBytes`, which also handles >255-byte labels via
 * labelhash exactly as the UniversalResolver expects.
 */
export function dnsEncodeName(name: string): `0x${string}` {
  return toHex(packetToBytes(name));
}

/**
 * The dotted name of a DNS-encoded one ('' for the root, `0x00`), or null when
 * it is malformed: no terminator, bytes past it, a label that is not UTF-8 or
 * holds a dot. Empty input (`0x`) is null too.
 */
export function dnsDecodeName(encoded: `0x${string}`): string | null {
  const bytes = hexToBytes(encoded);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const labels: string[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const length = bytes[offset];
    if (length === 0) {
      return offset === bytes.length - 1 ? labels.join('.') : null;
    }
    const end = offset + 1 + length;
    if (end > bytes.length) return null;
    let label: string;
    try {
      label = decoder.decode(bytes.subarray(offset + 1, end));
    } catch {
      return null;
    }
    if (label.includes('.')) return null;
    labels.push(label);
    offset = end;
  }
  return null;
}

// Validate ENS name format
export function validateEnsName(name: string): boolean {
  if (!name || name.length === 0) {
    return false;
  }

  if (nameByteLength(name) > MAX_ENS_NAME_LENGTH) {
    return false;
  }

  // Basic validation - contains at least one dot and ends with valid TLD
  const parts = name.split(".");
  if (parts.length < 2) {
    return false;
  }

  if (parts.length > MAX_NAME_LABELS) {
    return false;
  }

  // Check for empty labels
  for (const part of parts) {
    if (!part || part.length === 0) {
      return false;
    }
  }

  return true;
}

/**
 * Whether this service can look `name` up at all: validateEnsName's checks, and
 * a canonical form the lookups' namehash can hash. That namehash (ensjs) runs
 * each label through ENSIP-15 normalization and throws on one it rejects: a
 * disallowed character such as ':', '/', a space, a control character or '_'
 * after the start of a label, or an illegal mixture. Such a name has no node the
 * indexers or the chain can be asked about, so it is a client error (400); it
 * used to fail inside the lookup and be reported as an outage (503). Names that
 * normalize to another form (upper case, say) and encoded labelhashes (`[…]`)
 * still pass.
 */
export function isResolvableEnsName(name: string): boolean {
  if (!validateEnsName(name)) return false;
  // Canonicalizing can lengthen a name (ENSIP-15 maps 'ⅷ' to 'viii'), and the
  // canonical form is what keys the caches, so it must pass the caps too.
  const canonical = canonicalizeName(name);
  if (!validateEnsName(canonical)) return false;
  try {
    namehash(canonical);
    return true;
  } catch {
    return false;
  }
}

// Character set analysis
export function getCharacterSet(name: string): CharacterSet {
  const label = getLabel(name);
  return findCharacterSet(label);
}

export function findCharacterSet(label: string): CharacterSet {
  // regex digit only
  if (/^[0-9]+$/.test(label)) return characterSet.DIGIT;
  // regex latin letters only
  if (/^[a-zA-Z]+$/.test(label)) return characterSet.LETTER;
  // regex unicode mode, alphanumeric
  // \p{L} or \p{Letter}: any kind of letter from any language.
  // \p{N} or \p{Number}: any kind of numeric character in any script.
  if (/^[\p{L}\p{N}]*$/u.test(label)) return characterSet.ALPHANUMERIC;
  // regex emoji only
  if (/^[\p{Extended_Pictographic}|\p{Emoji_Component}]+$/gu.test(label)) return characterSet.EMOJI;

  return characterSet.MIXED;
}

// Get segment length using grapheme clusters
export function getSegmentLength(name: string): number {
  const label = getLabel(name);
  let count = 0;
  for (const _ of new Intl.Segmenter().segment(label)) {
    count++;
  }
  return count;
}

// Check if name is normalized
export function isNormalized(name: string): boolean {
  return _checkNormalized(name);
}

// How v1 shows a name that isn't normalized, on its card and in its metadata:
// the token id, shortened ("[0x1234...abcd].eth"), never the name, which can
// pass for another name. The token id is the .eth registrar's (the labelhash)
// for a .eth 2LD on the registry route, else the NameWrapper's (the namehash).
// Both hash the labels as given: the name doesn't normalize.
export function maskedName(name: string, registryType: 'registry' | 'namewrapper'): string {
  const labels = name.split('.');
  const tokenId = registryType === 'registry' && labels.length === 2 && labels[1] === 'eth'
    ? labelhash(labels[0])
    : namehashAsGiven(name);
  return tokenId.replace(/^(.{0,6}).*(.{4})$/, '[$1...$2].eth');
}

function _checkNormalized(name: string): boolean {
  try {
    return name === normalize(name);
  } catch {
    return false;
  }
}

