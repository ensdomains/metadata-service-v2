// Per-name cache generation. In D1, not KV: a KV read in another location can lag longer than a draw.
import { canonicalizeName } from '../utils/ens';

export interface NameGenerations {
  get(name: string): Promise<number>;
  // When the name was last bumped (epoch ms), 0 if never.
  lastPurgedAt(name: string): Promise<number>;
  bump(name: string): Promise<void>;
}

export class D1NameGenerations implements NameGenerations {
  constructor(private db: D1Database) {}

  async get(name: string): Promise<number> {
    const row = await this.db
      .prepare('SELECT generation FROM name_generation WHERE name = ?1')
      .bind(canonicalizeName(name))
      .first<{ generation: number }>();
    return row?.generation ?? 0;
  }

  async lastPurgedAt(name: string): Promise<number> {
    const row = await this.db
      .prepare('SELECT last_updated FROM name_generation WHERE name = ?1')
      .bind(canonicalizeName(name))
      .first<{ last_updated: number }>();
    return row?.last_updated ?? 0;
  }

  async bump(name: string): Promise<void> {
    await this.db
      .prepare(`
        INSERT INTO name_generation (name, generation, last_updated) VALUES (?1, 1, ?2)
        ON CONFLICT(name) DO UPDATE SET generation = generation + 1, last_updated = ?2
      `)
      .bind(canonicalizeName(name), Date.now())
      .run();
  }
}

// Null when it can't be read: the caller then serves without caching.
export async function readGeneration(generations: NameGenerations, name: string): Promise<number | null> {
  try {
    return await generations.get(name);
  } catch (err) {
    console.warn(`[name-generation] read failed for ${name}, not caching:`, err);
    return null;
  }
}

// Runs `write` only if the name was not purged since `generation` was read, and `undo` if a purge raced the write; false if one did.
export async function writeIfCurrent(
  generations: NameGenerations,
  name: string,
  generation: number | null,
  write: (generation: number) => Promise<void>,
  undo: () => Promise<void>,
): Promise<boolean> {
  if (generation === null) return true;
  if ((await generations.get(name)) !== generation) {
    console.log(`[name-generation] ${name} was purged meanwhile, not caching`);
    return false;
  }
  await write(generation);
  if ((await generations.get(name).catch(() => null)) !== generation) {
    console.log(`[name-generation] ${name} was purged during the write, removing it`);
    await undo();
    return false;
  }
  return true;
}

// Two Workers' clocks can disagree; a purge this close before the fetch still counts.
const CLOCK_MARGIN_MS = 5_000;

// Runs `write` only if the name was not purged since `startedAt`, and `undo` if a purge raced the write; false if one did.
export async function writeIfNotPurgedSince(
  generations: NameGenerations,
  name: string,
  startedAt: number,
  write: () => Promise<void>,
  undo: () => Promise<void>,
): Promise<boolean> {
  const purgedSince = async () => (await generations.lastPurgedAt(name)) > startedAt - CLOCK_MARGIN_MS;
  if (await purgedSince()) {
    console.log(`[name-generation] ${name} was purged meanwhile, not caching`);
    return false;
  }
  await write();
  if (await purgedSince().catch(() => true)) {
    console.log(`[name-generation] ${name} was purged during the write, removing it`);
    await undo();
    return false;
  }
  return true;
}
