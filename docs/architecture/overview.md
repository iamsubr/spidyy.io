# Spidyy architecture

## Processes and trust boundaries

| Process | Runs | Can do | Cannot do |
|---|---|---|---|
| Renderer (React, sandboxed, contextIsolation) | UI | Send zod-validated commands over an authenticated localhost WebSocket; call 6 preload functions | Touch Node, the filesystem, or keys |
| Electron main | Window, dialogs, `safeStorage` | Spawn the runtime, encrypt/decrypt keys, deliver them over the child IPC channel | Run tasks |
| Runtime (Node child, `ELECTRON_RUN_AS_NODE`) | All engines | Operate the browser, files (scoped), desktop (via adapter), call model APIs | Accept WebSocket connections without the per-launch token or from foreign origins |
| Native helper (`spidyy-helper`, Swift) | One command per invocation | AX tree/press/set value, CGEvent input, window/app lists, AVFoundation frames | Run shell commands or arbitrary code |

## Engines (runtime/src)

```
orchestration/   TaskManager (scheduling: one computer-operating task at a time), TaskRunner (lifecycle + agent loop)
crawler/         frontier.ts, engine.ts (scheduler/workers), graph.ts (knowledge graph + evidence), relevance.ts,
                 adapters/ web.ts, search.ts, localFiles.ts, document.ts
computer/        browser/browserOperator.ts, desktop/{computerAdapter,macosAdapter,unsupportedAdapter}.ts, filesystem/fsOperator.ts
intelligence/    providers/{provider,anthropic,openai}.ts, prompts/system.ts
tools/           registry.ts (validated tool execution), definitions.ts (≈35 tools)
verification/    verifier.ts
permissions/     pathGuard.ts
security/        untrusted.ts (prompt-injection boundary, consequential-action detection)
storage/         db.ts (node:sqlite)
events/          bus.ts → WebSocket fan-out
```

Engines never talk to the UI directly; they publish `ServerEvent`s on the bus (`node.upsert`, `edge.add`, `evidence.add`, `activity`, `confirm.request`, `frame`, `task.updated`, `report`).

## Task lifecycle

`created → analysing → planning → (awaiting_permission) → ready → running ⇄ paused / awaiting_confirmation → verifying → completed | failed | cancelled`

* Planning: the model calls `submit_plan` (objective, success criteria, steps, queries, URLs, keywords, consequential actions, desktop need). Without a model a heuristic plan is used.
* Permissions: if the plan needs folders or desktop control that the task lacks, the runner raises a permission request; the UI grants via the folder picker (`task.grant`) or the user continues without.
* Loop: each model turn may call tools; every tool result is followed by a status line with the crawl digest (new discoveries since the last turn) and any user messages. The model replans with `update_plan`.
* `finish` → verification checks → completed only if all pass; otherwise the failures are returned to the model (max 3 attempts).

## Concurrency

* Crawler workers (`concurrency`, default 3) fetch over HTTP in parallel with per-domain 1 req/s politeness; JS-heavy pages are rendered in a separate headless context.
* Visible browser actions are serialised through `BrowserOperator.lock`; desktop input through `desktopLock`. The TaskManager runs one task at a time so tasks never fight over the screen; others queue as `ready`.

## Data model (SQLite)

`tasks`, `nodes` (resources and graph nodes incl. frontier fields), `edges`, `evidence` (passages, findings, verifications), `activity`, `confirmations`, `settings`, `audit`. Page text is cached per node under `<data>/tasks/<id>/cache/` for `resource_read` and quote grounding.

## Decisions

* **Local runtime as a child process with a WebSocket** rather than in the main process: crash isolation, testable headless (`cli.ts`, e2e tests), same protocol for dev-in-browser.
* **`node:sqlite`** instead of a native module: no ABI rebuilds for Electron.
* **Search through the visible browser** instead of a search API: consistent with "human-facing interfaces", observable, and no extra keys. CAPTCHAs are surfaced to the user.
* **Background crawl over HTTP, interactive work in the visible browser**: fast parallel discovery without fighting the user-visible session; logged-in pages are indexed from the live DOM via `browser_index_links`.
* **Manual tool loop** (not an SDK tool runner) because the orchestrator needs pause/stop checkpoints, approval gates and status injection between tool calls.
