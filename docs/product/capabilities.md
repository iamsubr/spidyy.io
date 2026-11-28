# Capability matrix

States: **tested** = implemented and exercised by automated tests (or a recorded run); **implemented** = code paths exist but are not covered by automated tests in this environment; **planned**; **unsupported**. The same list is shown in the app (Settings → Capability matrix) from `runtime/src/capabilities.ts`.

| Area | Capability | State | Evidence |
|---|---|---|---|
| Crawler | Frontier: dedupe, statuses, priorities, limits, retries | tested | `tests/unit/frontier.test.ts` |
| Crawler | Relevance / novelty / depth scoring, AI-directed re-prioritisation | tested | `frontier`, `relevance` tests |
| Crawler | Continuous background exploration, robots.txt, domain scope, depth | tested | `tests/integration/crawler.test.ts` (real HTTP) |
| Crawler | Web search through visible browser (Bing, DuckDuckGo fallback) | tested | parser fixture test + live CLI/UI runs |
| Crawler | Local folder crawl, metadata, document contents | tested | orchestrator test |
| Crawler | PDF, DOCX/RTF, HTML, text parsing | tested | `documents.test.ts` |
| Crawler | JS-render fallback | implemented | used during live runs (“rendered JS”) |
| Crawler | OCR | planned | |
| Graph | Nodes/edges/evidence with provenance; live events | tested | crawler + runtime e2e |
| Graph | Findings with quote grounding | tested | orchestrator flows |
| Browser | Navigate, snapshot refs, click, type (+value verification), upload, keys, tabs, screencast | tested | `tests/end-to-end/browserAgent.test.ts` |
| Browser | Password field refusal, consequential click gating | tested | browserAgent e2e |
| Browser | CAPTCHA detection → takeover | implemented | |
| Desktop (macOS) | Apps, windows, frontmost, screen size, video frames | tested | `macosAdapter.test.ts` |
| Desktop (macOS) | Screenshot, AX tree/press/set value, mouse/keyboard | implemented | needs Accessibility + Screen Recording grants (not granted in CI) |
| Desktop (Windows) | UI Automation adapter | planned | |
| Filesystem | Scoped list/search/inspect/read; approved mkdir/move/copy/rename with verification; new files only | tested | `fsOperator`, `pathGuard`, orchestrator |
| AI | Planning, tool loop, replanning, verification feedback, pause/stop | tested | orchestrator test with a scripted provider |
| AI | Anthropic Claude provider | implemented | not called against the live API here (no key) |
| AI | OpenAI provider | implemented | not called against the live API here (no key) |
| AI | No-model crawl mode | tested | runtime e2e + live runs |
| Security | Token-authenticated localhost WebSocket, schema-validated commands | tested | runtime e2e |
| Security | Untrusted-content wrapping + injection flags | tested | security + orchestrator tests |
| Security | Keychain-encrypted keys (safeStorage) | implemented | |
| Security | Audit log | tested | orchestrator test |
| App | Electron shell, three-panel workspace, history, settings | implemented | launched locally; UI exercised in a browser preview |
| App | Packaging / code signing / notarisation | planned | |

## MVP workflows

| Workflow | Status |
|---|---|
| 1. Active web research | Works in crawl mode (extractive) and with a model (synthesised, sourced, `report_sources_explored` verified). |
| 2. Local file discovery & organisation | Works: folder crawl → proposal → approval → moves → on-disk verification (tested end to end with a scripted model). |
| 3. YouTube upload | Uses only generic capabilities: video frames for content, research, `browser_upload_file`, form filling, gated Publish, `browser_page_contains` verification (mechanics tested on a local studio page). Requires a model and your YouTube sign-in in the Spidyy browser. Not run against YouTube in this environment. |
| 4. Cross-application (document → presentation app) | Requires a model and macOS Accessibility; tools exist (`desktop_*`), not exercised here. |
| 5. Crawl while executing | Works: background crawl runs concurrently with the agent; digests of new discoveries are injected every turn. |
