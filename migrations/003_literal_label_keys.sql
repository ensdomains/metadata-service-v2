-- Rows now key on each label hashed as written. Drop rows for names with a `[`
-- label, which were keyed the old way; the next sync writes them again.

DELETE FROM domains WHERE name LIKE '%[%';
DELETE FROM migration_status WHERE name LIKE '%[%';
DELETE FROM registry_hierarchy WHERE (network, root_domain_id) IN (
  SELECT network, root_domain_id FROM registry_hierarchy WHERE name LIKE '%[%'
);
