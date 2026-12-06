# Spidyy

<p align="center">
  <a href="https://github.com/iamsubr/spidyy.io/raw/main/docs/media/spidyy-demo.mp4">
    <img src="docs/media/spidyy-demo-thumbnail.jpg" alt="Watch the 28-second Spidyy demo" width="820">
  </a>
  <br>
  <a href="https://github.com/iamsubr/spidyy.io/raw/main/docs/media/spidyy-demo.mp4"><b>▶ Watch the 28-second demo</b></a> · <a href="docs/media/spidyy-demo.mp4">view file</a>
</p>

**A universal AI computer operator and active digital crawler.** You describe an outcome; Spidyy plans, explores your permitted web and files, operates a visible browser (and, on macOS, desktop apps), extracts evidence with provenance, and only reports success after verifying the real result. You watch everything live and can pause, steer, take over or stop at any time.

This repository is a working MVP vertical slice, not a mock-up: the crawl map is drawn only from real discovery events, the live view is a real browser screencast, and task completion is gated on verification checks against real state.

## Quick start (macOS, Node 22.13+)

```bash
npm install
npm start          # builds runtime + UI + native helper, launches the Electron app
```

Then in the app:

1. **Settings → AI model**: pick **Claude (your login)** (no key: uses your signed-in Claude Code CLI), or paste an Anthropic (default model `claude-opus-5-5`), OpenAI or Google Gemini (default `gemini-3.5-flash`) API key and pick it as the active provider. Keys are encrypted with the macOS Keychain via Electron `safeStorage`. Without a key Spidyy runs in *deterministic crawl mode* (real search, crawling and ranked extraction, no reasoning or app operation).
2. **New task**: describe the outcome, optionally grant folders (read-only or read + write), allowed domains, desktop control and crawl limits.
3. Watch the **Live computer**, **Crawl map** and **Activity** panels; approve consequential actions when asked.

For desktop control, grant **Accessibility** and **Screen Recording** to Spidyy (Settings → Computer permissions → Request permissions). In development the permission is attributed to the app that launched Electron (e.g. Terminal).

### Headless CLI

```bash
npm run build:ts && npm run build:native
node dist/runtime/cli.js "Research the leading AI video generation platforms and compare their pricing" --max 40 --minutes 5
node dist/runtime/cli.js "Organise the video project files in this folder by project" --dir ~/Movies/Projects --write ~/Movies/Projects
```

`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` in the environment are used by the CLI. Confirmations are asked on stdin.

### Tests

```bash
npm test           # unit + integration + knowledge engine (70 tests)
npm run test:e2e   # real headless Chrome + WebSocket runtime end-to-end (6 tests)
```

## How it works

```
Renderer (React) ──ws://127.0.0.1 (token, zod-validated commands)──▶ Local runtime (Node child process)
     ▲ preload bridge (folder picker, keychain)                         │
Electron main ── spawns runtime, delivers keys over IPC                 ├─ Task orchestrator (lifecycle, loop, confirmations)
                                                                        ├─ AI layer (Anthropic / OpenAI providers, tool registry)
                                                                        ├─ Active crawler (frontier, scheduler, adapters, graph)
                                                                        ├─ Computer operator (Playwright browser, macOS adapter, fs)
                                                                        ├─ Verification engine
                                                                        └─ SQLite (tasks, nodes, edges, evidence, activity, audit)
```

* **Visible in-tab crawling** — crawling happens *in the Spidyy Chrome tab*: each resource is loaded in the tab, a spider overlay walks the live page top to bottom, its legs grab the links it discovers (boxed by real crawl status: cyan = relevant/queued, blue = found, dashed = skipped, red = blocked), extracted passages are highlighted, then it follows the best next link in the same tab. Links that only exist after JavaScript runs, and pages you're signed in to, are indexed from the live DOM. In AI mode every page the agent opens is crawled in place, and `crawl_in_tab` explores several pages while you watch. Optional background helpers (Settings → crawl limits → "Concurrent fetches") read PDFs and side branches in parallel.
* **Active crawler** — a persistent, deduplicated frontier with explicit statuses (`discovered / queued / exploring / explored / skipped / blocked / failed`), scored by relevance, information value, novelty, depth and per-domain cost. Background workers explore continuously *while* the agent acts; the agent widens or narrows the crawl (`crawl_enqueue`, `crawl_focus`). robots.txt, allowed domains, depth, resource/time/byte budgets and per-domain politeness are enforced. Adapters: web (fetch + JS-render fallback), search via the visible browser, local folders, documents (HTML, text, PDF, DOCX/RTF via `textutil`), browser pages (logged-in/JS pages indexed from the live DOM), desktop apps (accessibility tree → app/screen nodes).
* **Knowledge graph & evidence** — every resource, finding, action and verification is a node with provenance edges (`links_to`, `references`, `contains`, `extracted_from`, `modified_by`, `used_in_task`). Findings must cite source nodes; quotes are checked against the cached source text.
* **Computer operator** — Playwright drives a dedicated Chrome profile (headed, mirrored into the app via CDP screencast). Semantic element refs first; password fields and CAPTCHAs are never touched — Spidyy asks you to take over. The macOS `ComputerAdapter` uses a small Swift helper (AXUIElement, CGEvent, AVFoundation) plus `screencapture`/`open`.
* **AI layer** — provider-independent (`ModelProvider`). Planning via a structured `submit_plan` tool; execution via a controlled tool registry (no shell). Claude runs with adaptive thinking and server-side refusal fallbacks; assistant content is replayed unchanged.
* **Verification** — `finish` must include checks (`file_exists`, `dir_contains`, `file_contains`, `browser_url_contains`, `browser_page_contains`, `report_sources_explored`, `user_confirms`). Failures go back to the model to fix; three failures fail the task.
* **Safety** — consequential actions (publish/send/submit/purchase/delete/settings) need approval (also auto-detected from button labels); crawled content is wrapped as untrusted data with injection detection; filesystem access is symlink-safe and scoped per task; moves never overwrite and nothing is deleted; everything is audit-logged.

See [docs/architecture/overview.md](docs/architecture/overview.md), [docs/product/capabilities.md](docs/product/capabilities.md) and [docs/development/guide.md](docs/development/guide.md).

## Claude as Spidyy's brain, and Spidyy inside Claude

**Use your Claude login instead of an API key.** Settings → AI model → **Claude (your login)**. Spidyy hands each task to your own [Claude Code](https://claude.com/claude-code) CLI (sign in once: run `claude`, type `/login`). Claude does the reasoning; every action goes through Spidyy's own tools, served to Claude over a per-task MCP endpoint on `127.0.0.1` with a one-time token. Claude gets **no** built-in tools (no shell, no file edits) and no other MCP servers, and Spidyy's approvals, scope checks and audit log still apply.

**Give Claude Spidyy as a tool.** Register the bridge once (Spidyy must be running when Claude uses it):

```bash
npm run build:ts
claude mcp add --scope user spidyy -- node "$PWD/dist/runtime/mcp/stdio.js"
```

Claude Code then has `spidyy_run_task`, `spidyy_task_status`, `spidyy_get_report`, `spidyy_send_message`, `spidyy_stop_task` and `spidyy_list_tasks`. The bridge finds the running app through an owner-only `mcp-endpoint.json` in Spidyy's data folder (new address and token on every start, removed on exit). Claude cannot approve Spidyy's confirmations — you do that in the app.

## Market Knowledge & Learning Engine

Spidyy remembers what it sees. Pages it crawls are kept as **raw evidence**, facts are extracted into an **append-only market history** (prices, launches, discounts, ads, customer complaints, all with their sources), analytics turn that history into **evidence-backed insights** that keep observed facts apart from interpretation, and your ✓/✗ feedback becomes **versioned, human-validated datasets** for evaluation. No model is trained automatically.

* Desktop: **📚 Market knowledge** in the sidebar (search, price history, evidence, insights, weekly report, feedback).
* REST API: `http://127.0.0.1:<port>/v1` with workspace API keys and roles, started with the runtime (`SPIDYY_API_PORT`, `SPIDYY_ADMIN_TOKEN`; see `.env.example`).
* Works fully offline with the rule-based extractor; Claude/OpenAI/Gemini add model-based extraction and narrative.

```bash
npm run build:ts && npm run kb:migrate   # create/upgrade the knowledge & learning databases
SPIDYY_API_PORT=8787 SPIDYY_ADMIN_TOKEN=change-me npm run api
curl -s -X POST localhost:8787/v1/workspaces -H 'authorization: Bearer change-me' -H 'content-type: application/json' -d '{"name":"My brand"}'
```

Architecture, schema, API reference, security and known gaps: [docs/architecture/market-knowledge.md](docs/architecture/market-knowledge.md). Tests: `npm run test:knowledge`.

## Branding

The logo is `assets/spidyy-logo.png` (cut out from the supplied artwork; also used as the app icon). The name “Spidyy” is always set in **Brick Sans**: put your licensed font file at `src/renderer/assets/fonts/BrickSans.woff2` (or `.otf` / `.ttf`), or install it system-wide, then rebuild. Spidyy does not ship the font because the fonts published under that name are commercial or personal-use only.

## Status

What is verified, implemented, and still planned is tracked honestly in the in-app capability matrix and [docs/product/capabilities.md](docs/product/capabilities.md). Notably: the Claude/GPT providers are implemented but were not exercised against live APIs in automated tests (no key in the build environment); Windows UI Automation is designed but not implemented; OCR and app packaging/signing are not done.
