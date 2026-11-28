# Spidyy Market Knowledge & Learning Engine

Spidyy keeps what it observes. Every crawled page becomes **raw evidence**; extracted facts become an **append-only market history**; analytics turn that history into **evidence-backed insights**; and human feedback becomes **validated learning data**. These are three separate stores, and none of them are model weights.

```
 crawler (fetch / visible tab)   REST /v1/ingest   desktop app
            │                          │                │
            ▼                          ▼                ▼
   ┌──────────────────── IngestionPipeline ─────────────────────┐
   │ source → crawl run → content hash (dedupe) → Storage A put  │
   │ → job queue (retries) → Extractor (rule | llm, versioned)   │
   │ → entity resolution → append-only observations → events     │
   └─────────────────────────────────────────────────────────────┘
        │ A: ArtifactStore            │ B: knowledge.db (SMKB)        C: learning.db + JSONL exports
        │ local fs | S3/R2/MinIO      │ entities, observations,          feedback, examples,
        │ (original capture bytes)    │ events, insights, evidence       datasets, evaluation runs
        ▼                             ▼                                   ▲
                          Cognitive Core (Analyst, InsightEngine, Reports) │
                                      │                                    │
                          REST API /v1  ·  desktop “Market knowledge”  ──── feedback ✓ / ✗
```

## Repository findings and decisions

* The existing Spidyy runtime is **TypeScript/Node** (Electron app + local runtime, `node:sqlite`, WebSocket API, Playwright crawler). The brief asked to preserve a sound existing stack, so the engine is built **inside the runtime** (`src/runtime/knowledge/`) instead of a separate Python service.
* **PostgreSQL/pgvector/Redis/Docker are not installed** in the development environment. The engine uses **SQLite** with versioned migrations behind a repository layer, **FTS5** for keyword search, and a **SQLite-backed job table** for background work. Everything is workspace-scoped so a PostgreSQL adapter can replace the repositories later; see “Production notes”.
* The crawler already exists (frontier, background fetch, visible in-tab crawling). It was **not rebuilt**: a single `onCapture` hook hands each explored page to the pipeline.

## Storage

| Store | What | Where |
|---|---|---|
| A. Raw evidence | The original capture (HTML, text, structured items such as reviews/ads, hints) as a JSON envelope, content-addressed by SHA-256 | `ArtifactStore`: `LocalArtifactStore` (`<data>/knowledge/objects/ws/<workspace>/artifacts/…`) or `S3ArtifactStore` (AWS S3, Cloudflare R2, MinIO; SigV4 signing implemented directly, presigned GET URLs) |
| B. Market knowledge (SMKB) | Workspaces, keys, sources, crawl runs, artifact metadata, entities, observations, events, pain points, insights, evidence links, contradictions, processing runs, jobs, LLM usage, audit | `<data>/knowledge/knowledge.db` |
| C. Learning | Feedback, learning examples, datasets (metadata), evaluation runs; dataset files are JSONL in Store A under `ws/<workspace>/datasets/` | `<data>/knowledge/learning.db` |

Reading an artifact verifies its checksum; a modified evidence file is rejected.

## Schema (migration 1 `smkb_core`, migration 2 `artifact_sightings`)

`workspaces` · `api_keys` (sha256 of secret, role) · `sources` (kind, reliability, terms note; unique per workspace+base URL) · `crawl_runs` (status, attempts, idempotency key) · `raw_artifacts` (url, content_hash, storage_key, captured/published, **last_seen_at, seen_count**) · `market_entities` (brand/product/category/topic, normalised name, parent, aliases) · `brands`, `products` (subtype rows) · `processing_runs` (extractor, extraction_version, model, prompt_version, tokens, cost; unique per artifact+extractor+version) · **`market_observations`** · `extracted_events` · `pain_points` + `pain_point_mentions` · `insights` + `insight_evidence` (role support/contradict/context) · `contradictions` · `jobs` · `llm_usage` · `audit_log` · `knowledge_fts` (FTS5).
Learning DB: `feedback` (verdict, correction, snapshot) · `learning_examples` (task, input, expected_output, status candidate/approved/rejected) · `datasets` (name, version, sha256, purpose evaluation/training) · `dataset_examples` · `evaluation_runs`.

Foreign keys, `ON DELETE CASCADE` from workspaces, uniqueness constraints (non-null keys where SQLite would treat NULLs as distinct) and indexes on `(workspace_id, entity_id, attribute, observed_at)`, `(workspace_id, event_type, observed_at)` etc.

## Historical market memory

`market_observations` is **append-only**. Each row stores `new_value` (JSON), `value_numeric`, `previous_value` (the latest earlier value for the same entity+attribute), `observed_at` (when it was true) vs `captured_at` (when Spidyy saw it), source URL, artifact, processing run, extractor version, confidence and `validation_status` (`unvalidated | validated | rejected | superseded`).

* ₹499 → ₹479 → ₹449 are three rows; `GET /v1/entities/:id/history?attribute=price` returns all three with previous values and evidence links, and two `price_decrease` events (−4.01 %, −6.26 %).
* **Idempotency:** a content-derived `dedupe_key` (entity, attribute, value, day, artifact, extractor version) means the same fact from the same evidence is stored once. Identical page content is stored once as an artifact; later re-sightings bump `seen_count`/`last_seen_at`.
* **Corrections & supersession:** a human correction is a *new* observation (`extraction_version = human:<reviewer>`) whose `supersedes_id` points at the original (status `rejected`). Reprocessing with a newer extractor version marks older-version observations from that artifact `superseded`. Nothing is deleted; analytics exclude `rejected`/`superseded` rows by default.

## Cognitive Core

* **Extractors** (`Extractor` interface, versioned): `RuleExtractor` (schema.org JSON-LD, commerce meta tags, ₹ fallback, discounts, D2C pain-point lexicon for reviews/comments, ads) and `LlmExtractor` (any configured provider; structured output via a validated `submit` tool, retries, quotes must appear verbatim in the source or the signal is dropped; prompt `extract-v1`).
* **Model abstraction**: reuses Spidyy's provider layer (Claude, OpenAI, Gemini) + `callStructured` (zod schema, retries, token/cost/latency) + `MockModelProvider` (deterministic, used in tests). No fine-tuning.
* **Entity resolution**: normalisation (case, accents, legal suffixes, pack sizes), aliases, token-set similarity ≥ 0.8; merges are recorded when humans correct them.
* **Analyst**: confidence = f(evidence count, source diversity, source reliability, extraction confidence, consistency, validated share) with a full breakdown; period comparison; pain-point trends; contradiction detection (same entity+numeric attribute, different sources, within 24 h, >2 % apart); opportunity heatmap (category × pain point, growth vs tracked supply).
* **InsightEngine** (evidence-first): facts are computed deterministically and each carries observation ids. An optional model may add interpretation, hypotheses and recommendations, which must cite fact indexes; uncited ones are dropped, and model output is never stored as a fact. Insights store `observed_facts`, `interpretation`, `hypotheses`, `recommendations`, `limitations`, `confidence_*`, `comparison_period`, `generator`, `prompt_version`. With no evidence the API returns `422 insufficient_evidence` rather than inventing anything.
* **Reports**: weekly report (pricing, new products, discounts, complaint trends, ads, contradictions, linked insights; markdown + JSON) and change alerts.

## Learning pipeline (no uncontrolled self-training)

1. A signal is stored with evidence. 2. A reviewer marks it correct / incorrect (+ correction) / uncertain (`POST /v1/feedback`, or ✓/✗ in the desktop app). 3. Market memory is updated (validated / rejected + superseding correction). 4. A **candidate** learning example is created in the learning DB. 5. A reviewer approves it. 6. Approved examples are frozen into a **versioned dataset** (`name`, `version` = previous + 1, SHA-256) exported as JSONL. 7. `POST /v1/evaluations` scores a system (`rule`, or `llm` when a model is configured) and stores per-case results for comparison. 8. Training-format exports (`purpose: training`, chat-messages JSONL) are **refused unless the workspace has set `trainingExportAllowed`**. Nothing launches a training job.

## API (`/v1`, JSON, `Authorization: Bearer spk_…`)

Roles: `admin` (all), `analyst` (read, ingest, analyse, datasets), `reviewer` (read, feedback, validate), `ingest` (push captures only). Workspace creation uses the bootstrap `SPIDYY_ADMIN_TOKEN`. Errors: `400 validation_error`, `401`, `403`, `404`, `413`, `422 insufficient_evidence|unprocessable`, `429` (per-key token bucket), `500` (logged with request id).

| Area | Endpoints |
|---|---|
| System | `GET /health` · `POST /workspaces` (admin token) · `GET/PATCH/DELETE /workspace` (`?confirm=<id>`) · `POST /workspace/retention` · `POST /api-keys` · `DELETE /api-keys/:id` · `GET /audit` · `GET /metrics/quality` |
| Sources | `POST/GET /sources` · `GET /sources/:id/freshness` · `GET /crawl-runs` |
| Ingestion | `POST /ingest` (`process: async|sync`, `extractor: rule|llm`, `idempotencyKey`) · `GET /artifacts` · `GET /artifacts/:id` (+ processing history) · `GET /artifacts/:id/content` · `GET /artifacts/:id/url` (S3 signed URL) · `POST /artifacts/:id/reprocess` |
| Knowledge | `POST/GET /entities` · `GET /entities/:id` · `GET /entities/:id/history` · `GET /entities/:id/changes` · `POST/GET /observations` · `GET /observations/:id/evidence` · `GET /search?q=` · `GET /pain-points` |
| Cognitive | `POST /extract` (dry run) · `POST /analyze/compare` · `POST /insights/generate` (`pricing`, `pain_points`, `launches`) · `GET /insights` · `GET /insights/:id` (+ evidence detail) · `POST /insights/:id/confidence` · `POST /contradictions/detect` · `GET /contradictions` · `GET /reports/weekly` · `GET /opportunities/heatmap` · `GET /alerts` |
| Learning | `POST/GET /feedback` · `GET /learning-examples` · `POST /learning-examples/:id/validate` · `POST/GET /datasets` · `GET /datasets/:id/export` · `POST/GET /evaluations` |

The desktop app uses the same engine through the authenticated WebSocket (`knowledge` command) for the local workspace `ws_local`.

## Crawler integration

`CrawlEngine` calls `onCapture({url, html, text, title, via, nodeId})` for every page it explores (background fetch or visible tab). `TaskManager` ingests it into `ws_local` with idempotency key `<task>:<node>:<via>`. Capture is **off-switchable** (Settings → Market knowledge) and **skipped for tab pages in “everyday Chrome” mode**, where signed-in pages could contain private data. Capture never breaks crawling; failures are logged. Robots.txt, domain scope and “never bypass CAPTCHAs/logins/paywalls” rules of the crawler still apply.

## Security & data protection

Workspace id on every row and in every query (repositories take `workspaceId` first; tests prove cross-workspace 404s); hashed API keys with roles; timing-safe admin token; zod validation on all inputs; parameterised SQL only; body-size limits; per-key rate limiting; storage keys validated against traversal; checksum-verified evidence; S3 presigned URLs (15 min); secrets from environment only (`.env.example`); audit log of writes; retention (`retentionDays` purges raw evidence, keeping observation provenance metadata) and full workspace deletion across all three stores. Crawled content is treated as untrusted data and wrapped before reaching any model.

## Observability

`GET /v1/metrics/quality`: crawl success rate, extraction success rate, processing latency, duplicate artifact rate, evidence attachment rate, validated/rejected observation counts, insight confidence distribution, LLM tokens and estimated cost, last capture time, job queue state. Model and prompt versions are stored on processing runs, observations and insights, so outputs remain traceable and artifacts can be reprocessed with newer logic.

## Operations

* `npm run build:ts && npm run kb:migrate`: apply migrations (also applied automatically at startup) and print schema versions.
* `npm run api`: headless runtime + REST API (`SPIDYY_API_PORT`, default random; `SPIDYY_API_HOST` default `127.0.0.1`).
* Docker: `docker compose up` (API on `127.0.0.1:8787`), `--profile s3` adds MinIO.
* **Backup:** stop writes (or use SQLite's online backup) and copy `knowledge.db`, `learning.db` (with `-wal` files) and the `objects/` directory (or rely on bucket versioning for S3). Restore by putting them back; migrations are forward-only and idempotent.

## Production notes and known gaps (honest status)

* **PostgreSQL + pgvector** are not implemented. The SQL is plain and workspace-scoped, so a Postgres adapter (JSONB for value columns, `tsvector` for search, row-level security keyed on `workspace_id`) is the next step for multi-user hosting. **Semantic (vector) retrieval is not implemented**; search is FTS5 keyword search.
* **Redis/queue:** background jobs use a SQLite table with retries and exponential backoff in one process; a distributed queue is needed for multiple workers.
* **Docker files are provided but were not built or run** in this environment (Docker unavailable).
* **S3 adapter:** SigV4 signing is verified against AWS's published test vector; PUT/GET/DELETE against a real bucket were not exercised here.
* The REST API binds to `127.0.0.1` by default; put TLS termination in front before exposing it.
* Users/SSO are not implemented; access is per-workspace API keys (the desktop app is single-user on `ws_local`).
* Ad libraries, social and YouTube comments are supported as **pushed captures** (`items`), not as dedicated collectors.
