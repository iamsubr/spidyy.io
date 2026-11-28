// Spidyy Market Knowledge Base (SMKB) schema — Storage B (structured market knowledge).
// Every customer record carries workspace_id; repositories always filter by it.
import type { Migration } from './migrate';

export const KNOWLEDGE_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'smkb_core',
    sql: `
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  retention_days INTEGER,                       -- NULL = keep forever
  training_export_allowed INTEGER NOT NULL DEFAULT 0, -- explicit consent before any training export
  created_at TEXT NOT NULL
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,                -- sha256 of the secret; the secret is shown once
  label TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','analyst','reviewer','ingest')),
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('website','competitor_site','product_page','ecommerce','reviews','social','youtube','ad_library','news','integration','other')),
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  identity TEXT,                                -- e.g. domain or account handle
  reliability REAL NOT NULL DEFAULT 0.7 CHECK (reliability BETWEEN 0 AND 1),
  terms_note TEXT,                              -- what we may collect / retention constraints
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, base_url)
);

CREATE TABLE crawl_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  method TEXT NOT NULL,                         -- spidyy_tab | spidyy_fetch | api_push | manual
  status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  idempotency_key TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  stats TEXT NOT NULL DEFAULT '{}',
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX crawl_runs_ws ON crawl_runs (workspace_id, started_at);

CREATE TABLE raw_artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  crawl_run_id TEXT REFERENCES crawl_runs(id) ON DELETE SET NULL,
  url TEXT NOT NULL,
  content_hash TEXT NOT NULL,                   -- sha256 of the stored bytes (dedupe key)
  storage_key TEXT NOT NULL,                    -- reference into the artifact store (Storage A)
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  title TEXT,
  text_excerpt TEXT,                            -- first part of extracted text, for search/preview
  collection_method TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  source_published_at TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  UNIQUE (workspace_id, url, content_hash)
);
CREATE INDEX raw_artifacts_ws ON raw_artifacts (workspace_id, captured_at);
CREATE INDEX raw_artifacts_hash ON raw_artifacts (workspace_id, content_hash);

CREATE TABLE market_entities (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('brand','product','category','topic')),
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  parent_id TEXT REFERENCES market_entities(id) ON DELETE SET NULL, -- product -> brand, etc.
  parent_key TEXT NOT NULL DEFAULT '',          -- parent_id or '' (NULLs are distinct in UNIQUE)
  aliases TEXT NOT NULL DEFAULT '[]',
  attributes TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, entity_type, normalized_name, parent_key)
);
CREATE INDEX entities_ws ON market_entities (workspace_id, entity_type);

CREATE TABLE brands (
  entity_id TEXT PRIMARY KEY REFERENCES market_entities(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  website TEXT,
  is_competitor INTEGER NOT NULL DEFAULT 1,
  is_own_brand INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE products (
  entity_id TEXT PRIMARY KEY REFERENCES market_entities(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_entity_id TEXT REFERENCES market_entities(id) ON DELETE SET NULL,
  category_entity_id TEXT REFERENCES market_entities(id) ON DELETE SET NULL,
  url TEXT,
  sku TEXT
);

CREATE TABLE processing_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  raw_artifact_id TEXT NOT NULL REFERENCES raw_artifacts(id) ON DELETE CASCADE,
  extractor TEXT NOT NULL,
  extraction_version TEXT NOT NULL,
  model TEXT,
  prompt_version TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  observations_created INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (workspace_id, raw_artifact_id, extractor, extraction_version)
);

-- Append-only market memory: a new value never overwrites an older observation.
CREATE TABLE market_observations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES market_entities(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  raw_artifact_id TEXT REFERENCES raw_artifacts(id) ON DELETE SET NULL,
  processing_run_id TEXT REFERENCES processing_runs(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,                     -- price | discount | product_listing | ad_creative | complaint | review | mention | launch | other
  attribute TEXT NOT NULL,                      -- e.g. price, discount_pct, availability, pain_point
  previous_value TEXT,                          -- JSON, the latest earlier value for (entity, attribute)
  new_value TEXT NOT NULL,                      -- JSON
  value_numeric REAL,                           -- numeric copy for range/trend queries
  unit TEXT,
  quote TEXT,                                   -- verbatim supporting text from the source
  source_url TEXT,
  source_published_at TEXT,
  observed_at TEXT NOT NULL,                    -- when the fact was true in the world
  captured_at TEXT NOT NULL,                    -- when Spidyy collected it
  confidence_score REAL NOT NULL CHECK (confidence_score BETWEEN 0 AND 1),
  validation_status TEXT NOT NULL DEFAULT 'unvalidated' CHECK (validation_status IN ('unvalidated','validated','rejected','superseded')),
  supersedes_id TEXT REFERENCES market_observations(id) ON DELETE SET NULL,
  extraction_model TEXT,
  extraction_version TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, dedupe_key)
);
CREATE INDEX obs_entity_attr_time ON market_observations (workspace_id, entity_id, attribute, observed_at);
CREATE INDEX obs_type_time ON market_observations (workspace_id, event_type, observed_at);
CREATE INDEX obs_artifact ON market_observations (raw_artifact_id);

-- Derived events (e.g. a price change) always point back at the observation that revealed them.
CREATE TABLE extracted_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  observation_id TEXT NOT NULL REFERENCES market_observations(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES market_entities(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,                     -- price_increase | price_decrease | new_product | discount_started | complaint ...
  summary TEXT NOT NULL,
  magnitude REAL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, observation_id, event_type)
);
CREATE INDEX events_ws_time ON extracted_events (workspace_id, occurred_at);

CREATE TABLE pain_points (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  category_entity_id TEXT REFERENCES market_entities(id) ON DELETE SET NULL,
  category_key TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL,
  normalized_label TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, normalized_label, category_key)
);
CREATE TABLE pain_point_mentions (
  pain_point_id TEXT NOT NULL REFERENCES pain_points(id) ON DELETE CASCADE,
  observation_id TEXT NOT NULL REFERENCES market_observations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  PRIMARY KEY (pain_point_id, observation_id)
);

CREATE TABLE insights (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                           -- pricing_trend | pain_point_trend | launch_activity | contradiction | opportunity | weekly_report
  title TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '{}',             -- entities, attribute, periods
  observed_facts TEXT NOT NULL,                 -- JSON [{text, observation_ids[]}] — what sources show
  interpretation TEXT,                          -- what it might mean (labelled)
  hypotheses TEXT NOT NULL DEFAULT '[]',        -- what needs investigation
  recommendations TEXT NOT NULL DEFAULT '[]',
  limitations TEXT NOT NULL DEFAULT '[]',
  confidence_score REAL NOT NULL,
  confidence_breakdown TEXT NOT NULL DEFAULT '{}',
  comparison_period TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','rejected')),
  generator TEXT NOT NULL,                      -- e.g. analytics@1 or llm:<model>
  prompt_version TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX insights_ws ON insights (workspace_id, created_at);
CREATE TABLE insight_evidence (
  insight_id TEXT NOT NULL REFERENCES insights(id) ON DELETE CASCADE,
  observation_id TEXT NOT NULL REFERENCES market_observations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('support','contradict','context')),
  PRIMARY KEY (insight_id, observation_id)
);

CREATE TABLE contradictions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES market_entities(id) ON DELETE CASCADE,
  attribute TEXT NOT NULL,
  observation_a TEXT NOT NULL REFERENCES market_observations(id) ON DELETE CASCADE,
  observation_b TEXT NOT NULL REFERENCES market_observations(id) ON DELETE CASCADE,
  detail TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, observation_a, observation_b)
);

-- Background work (ingestion, processing) with retries; replaces an external queue for now.
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after TEXT NOT NULL,
  last_error TEXT,
  dedupe_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, dedupe_key)
);
CREATE INDEX jobs_ready ON jobs (status, run_after);

CREATE TABLE llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT,
  tokens_in INTEGER NOT NULL,
  tokens_out INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  latency_ms INTEGER NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  at TEXT NOT NULL
);
CREATE INDEX audit_ws ON audit_log (workspace_id, at);

-- Keyword search across observations and artifacts (contentless FTS index keyed by row id).
CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  workspace_id UNINDEXED, kind UNINDEXED, ref_id UNINDEXED, title, body, tokenize = 'porter unicode61'
);
`,
  },
  {
    version: 2,
    name: 'artifact_sightings',
    // Identical content captured again is not stored twice, but a re-sighting is still evidence
    // that the page (e.g. a price) was unchanged at that later time.
    sql: `
ALTER TABLE raw_artifacts ADD COLUMN last_seen_at TEXT;
ALTER TABLE raw_artifacts ADD COLUMN seen_count INTEGER NOT NULL DEFAULT 1;
UPDATE raw_artifacts SET last_seen_at = captured_at WHERE last_seen_at IS NULL;
`,
  },
];
