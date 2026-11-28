# Development guide

* `npm run build:ts` — compile main, preload and runtime (TypeScript 7, CommonJS output via `module: nodenext`).
* `npm run build:renderer` — Vite build of the React UI into `dist/renderer`.
* `npm run build:native` — compile `native/macos/SpidyyHelper.swift` into `dist/native/spidyy-helper`.
* `npm start` — build everything and launch Electron. `npm run dev` — Vite HMR + Electron.
* UI in a plain browser: `SPIDYY_PORT=47800 SPIDYY_TOKEN=dev-token node dist/runtime/server.js` and `npx vite`, then open `http://localhost:5173/?port=47800&token=dev-token`.
* `SPIDYY_HEADLESS=1` runs the Spidyy browser headless (tests/CI). `SPIDYY_LOG_LEVEL=debug` for verbose runtime logs (stderr, JSON lines).
* Data lives in `~/Library/Application Support/spidyy` (Electron) or `SPIDYY_DATA_DIR`.

## Adding a tool

Add a `defineTool` in `runtime/src/tools/definitions.ts` with a zod schema, a narrow `run`, an `activity()` line for the feed, and graph updates for anything it discovers or changes. If it can have external consequences, route it through `ctx.confirm(...)`.

## Adding a crawl adapter

Publish discoveries through `CrawlFrontier.discover()` (web-like resources) or `TaskGraph.ensure()/link()` (local/app resources) so the crawl map and verification see them. Never write to the UI directly.

## Test doubles

`tests/integration/orchestrator.test.ts` and `tests/end-to-end/browserAgent.test.ts` use a `ScriptedProvider` — a deterministic test double for the model. Production code never uses it.
