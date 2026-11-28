// Storage C metadata: learning & evaluation data lives in its own database, separate from the
// market knowledge base. Model weights are not stored anywhere in Spidyy.
import type { Migration } from './migrate';

export const LEARNING_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'learning_core',
    sql: `
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('observation','insight','entity_match','pain_point','extraction')),
  target_id TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('correct','incorrect','uncertain')),
  correction TEXT,                -- JSON: the corrected value / label
  snapshot TEXT NOT NULL,         -- JSON copy of what was judged (input + output), so the example survives later edits
  reviewer TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX feedback_ws ON feedback (workspace_id, created_at);

CREATE TABLE learning_examples (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task TEXT NOT NULL,             -- signal_classification | entity_resolution | pain_point_classification | insight_quality | extraction
  input TEXT NOT NULL,            -- JSON
  expected_output TEXT NOT NULL,  -- JSON
  source_feedback_id TEXT REFERENCES feedback(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate','approved','rejected')),
  approved_by TEXT,
  approved_at TEXT,
  contains_private_data INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, source_feedback_id)
);
CREATE INDEX examples_ws ON learning_examples (workspace_id, task, status);

CREATE TABLE datasets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  task TEXT NOT NULL,
  example_count INTEGER NOT NULL,
  storage_key TEXT NOT NULL,      -- JSONL export in the artifact store (datasets/ prefix)
  sha256 TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('evaluation','training')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, name, version)
);
CREATE TABLE dataset_examples (
  dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  example_id TEXT NOT NULL REFERENCES learning_examples(id) ON DELETE CASCADE,
  PRIMARY KEY (dataset_id, example_id)
);

CREATE TABLE evaluation_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  system_under_test TEXT NOT NULL, -- e.g. rule-extractor@2 or llm:gemini-3.5-flash-lite@prompt-v1
  total INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  accuracy REAL NOT NULL,
  results TEXT NOT NULL,          -- JSON per-case results
  created_at TEXT NOT NULL
);
`,
  },
];
