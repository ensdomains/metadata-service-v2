-- Per-name cache generation, bumped by the webhook on each purge (src/services/name-generation.ts).
CREATE TABLE IF NOT EXISTS name_generation (
  name TEXT PRIMARY KEY, -- canonical name, shared by both networks
  generation INTEGER NOT NULL,
  last_updated INTEGER NOT NULL
);
