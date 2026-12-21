# Changelog

## 0.10.9 — 2026-12-21

- Add optional session goals across harness contracts, session projections,
  workflow script APIs, CLI/MCP actions, and Mcode/Ncode ACP, with a Cockpit
  goal panel that stays collapsed until opened or active.
- Give each statusline phase bar a distinct glyph, switch multiline session
  rows to bracketless waterline bars with clean badge endings, persist session
  origin kind and background flags across `sessions.running` and
  `sessions.tree` (suppressing background sessions unless explicitly focused),
  and bound `ToolFactsCollector` dirty tool delta flushes.
- Sign `SessionActivity` records with a canonical `sig` tool-argument digest
  paired with the tool name (dropping stale signatures on conflicting
  permission calls), and diff-gate and phase `EnvironmentContextProvider`
  `turnContext` sections (`full`, `sparse`, `exit`) via atomic SQLite
  `session_context_hashes` writes.
- Add optional native `SessionControl.fork()` support for Pi and Codex with
  pool-room and caller-ceiling enforcement while marking ZCode fork
  unsupported.
- Auto-approve bound `niwa` MCP server tools in Codex across start, resume,
  and fork while leaving third-party servers unchanged, and classify usage and
  subscription limits as delivered account quota failures (carrying
  `resetAtMs` and `retryAfterMs` when provided) in Ncode and shared ACP
  handling.

## 0.10.8 — 2026-12-18

- Offload oversized workflow inputs and arguments, session turn answers and
  diagnostics, queued agent turns, messages, and request payloads to the
  artifact store with transparent hydration across projections, waits, recovery
  digests, `workflow.stats`, and agent/Telegram consumers; enforce a 16 MiB
  artifact and UTF-8 wire-line cap that settles over-cap turns as failed
  without leaking leases.
- Make `session.resume` with a prompt return as soon as the harness accepts the
  turn across Codex, Claude cold resume, Mcode/Ncode, Pi, and ZCode, avoiding
  deadlocks on reverse permission requests.
- Add `delivery: "delivered"` to `TurnFailure` for protocol-confirmed failed
  turns so session resilience settles them terminally, releases charges, and
  drains queued turns without blind replay; re-open half-open provider pool
  gates on the first verified mid-turn progress event, fix concurrent outbox
  flushing, admit workflow sessions before launch with batch cancellation and
  zero-turn missing-session recovery, queue re-entrant host commit publication
  FIFO with independent workflow dispatch sequencing, and pin sandboxed
  `niwa mcp` launches to the booted client release runtime.
- Add the zero-Zod `niwa statusline agy` command (`--multiline`, `--row`,
  `--focus`/`--mission`, `--wrap`, `--width`, `--ascii`, `--color`) and
  universal bounded, phase-segmented, and rising-waterline Braille progress
  bars with per-swarm rows and compact completion badges, and fix Cockpit
  glance row grid squeezing when long fact chips are shown.
- Expose `parent` and `isSubagent` session lineage in listings and history
  metadata across Claude Code, Codex, and Antigravity readers with race-safe
  SQLite cache migration, and export `actorHarness`, `hybridHarnessRouter`,
  `TimelineRunner`, scoreboard utilities, and bounded `TestClock` stepping from
  `@niwa-labs/testing`.

## 0.10.7 — 2026-12-17

- Mark blocking wait actions (`session.turn-wait`, `session.turn-wait-many`,
  `session.turn`, `session.ask`, `session.ask-and-wait`, `workflow.wait`,
  `task.result`, and `*.wait` plugin actions) with an explicit `blocking`
  metadata flag and exclude them from default MCP catalogs unless
  `--allow-blocking` or `NIWA_MCP_ALLOW_BLOCKING=1` is enabled.
- Return actionable `niwa wait` CLI hints when a gated blocking action is
  called over MCP, preserve explicitly listed `visible` actions (such as
  bound Swarm worker parking), and update bundled `niwa` and `niwa-workflows`
  skills to use MCP for short calls and CLI for waiting.
- Run the GitHub Actions release build on Ubuntu without the full test matrix.

## 0.10.6 — 2026-12-17

- Leave pending subscriptions for the next host on shutdown and restrict
  `ProcFinished` records to the `proc` provider.
- Wait for the built-in workflow catalogue before resolving workflow runs,
  account for transferred session turns once, and report missing turn usage
  and run isolation in workflow inspection.
- Bind sandboxed app workflow starts and inspections to the active approved
  release version, add configurable `compactAppIds` on web handlers, and keep
  Cockpit navigation, journal drawers, and workflow progress in sync with runs.

## 0.10.5 — 2026-12-17

- Declare standard API, subscription, and OAuth refresh hosts in every harness
  sandbox profile by default (Claude across all platforms, Codex, DeepSeek,
  Mcode, Ncode, OpenCode, Pi, and ZCode), deduplicating additive `net` lists
  while preserving `boxProfile.net` overrides.
- Implement live and read-only `listModels()` discovery across Grok, Mcode,
  Ncode, ZCode, DeepSeek, and Claude Code controls, preferring active session
  catalogs and respecting per-profile configurations without writing sessions
  or exposing credentials.
- Upgrade Cockpit session launch and New Session screens to load the full
  paginated model catalog via `harness.models`, auto-refresh configured or
  stale catalogs with a manual refresh control, keep model picking dropdown-only,
  and support optional named profile selection.

## 0.10.3 — 2026-12-16

- Unify Ncode profile storage under `<NCODE_HOME || ~/.ncode>/profiles/<profile || default>`
  across session launch, warm and cold resume, history reading, discovery, and
  sandbox confinement, passing explicit `--profile <name|default>` and `NCODE_*`
  environment variables while leaving `@niwa-labs/harness-mcode` untouched.
- Harden Ncode launcher discovery to pin verified `cli.js` targets, grant
  hoisted or workspace SQLite runtime packages and verified pinned Node
  executables as program paths, and match `NCODE_BUILD_ID` for versioned
  releases without opening parent roots or sibling profiles.

## 0.10.2 — 2026-12-16

- Add `niwa update` (with `--check`, `--yes`, `--tag`, `--only`, `--registry`,
  `--restart`, `--force`, `--composition`, and `--json`/`--agent`/`--human`
  modes) to inspect and atomically update both global or staged CLI
  installations and `<home>/package.json` `@niwa-labs` packages with rollback
  safety, stale lock reclamation, and workflow-aware host restart.
- Add `niwa --version` / `-V` and lazy `update` dispatch in `bin/niwa.ts`
  without impacting the zero-Zod CLI fast path.
- Stabilize macOS CI tests by deferring Cockpit boot import until Happy DOM is
  registered, scoping git zero-IO filesystem spies to test paths, injecting a
  stub `nono` path for pure `reproduce()` checks, using a hermetic fake `dsh`
  binary, guarding SQLite rollback on timeout, and raising tight CI timeouts.

## 0.10.1 — 2026-12-16

- Fix stored workflow dependency resolution under Bun's isolated linker
  (`node_modules/.bun/.../node_modules`) by locating the innermost
  `node_modules` directory in `modulesDir()` so stored scripts importing `zod`
  or Niwa subpaths resolve cleanly in clean-room npm installations.
- Sync `@niwa-labs/niwa-mcode-stack` in the shared package boundary graph and
  expand clean-room release verification to register and execute a stored
  workflow importing `zod`.

## 0.10.0 — 2026-12-16

- Package `@niwa-labs/niwa` for public Bun-first npm distribution with curated
  subpath exports, private internal module mappings (`#niwa/*`), prebuilt
  Cockpit static assets, a ready-to-extend `@niwa-labs/niwa/tsconfig` consumer
  preset, shared Cockpit import-map aliases for external `@niwa-labs/niwa/*` UI
  modules, installed-package path resolution for MCP sandboxes, skills, and
  workflow checks, and automated GitHub Actions OIDC release verification and
  publishing.
- Rewrite the OpenCode harness adapter onto the external `opencode acp` CLI
  binary over stdio, removing the embedded OpenCode server runtime bundle and
  its `@opencode/*` and `effect` dependencies.
- Read persisted session workspace directories and parent IDs from
  `runtime-state.sqlite` in the `mcode` and `ncode` harness readers and cold
  resume paths so externally started sessions resolve their real working
  directory instead of falling back to the daemon's cwd.

## 0.9.0 — 2026-12-16

- Add the `@niwa-labs/decision` base plugin (`defineDecision`, `decision`,
  workflow `decide()`, and `runDecisionProbeBatch`) for typed state decisions
  with deterministic spec hashing, strict `noul`/`choice`/`score` invariants,
  bounded-concurrency batch execution, generation-guarded circuit breaking, and
  `llama-server`, pluggable `systemone`, and `scripted` engines.
- Add typed access rule builders (`allow`, `ask`, `allowWildcard`,
  `askWildcard`, `intersect`) and entry-boundary principal/channel minting in
  `@niwa-labs/core`, fail-closed per-request live access scopes (`api.scope`,
  `api.bindScope`, `api.requireScope`) intersected with standing grants, full
  `RuleSpecSchema` support in workflow `visible`, a guard preventing limited
  callers from widening persistent session grants on resume, and per-turn MCP
  authorization fencing (`mcpTurnFenceFor`, `beginMcpTurn`/`endMcpTurn`) for
  shared `pi` conversations.
- Add named session launch profiles (`defineProfiles`, `profile` on
  `session.start` and workflow agents), startup `ModelCatalog` warmup with
  `harness.models.refresh`, `session.sleep` idle eviction, and `session.reopen`
  conversation handoff; default `session.list` to managed sessions (updating
  MCode `niwa agent attach` to query native history), support session-only
  `session.turn-wait` calls with `idle`/`ended`, `still-running`, and early
  `waiting-input` wakeups plus compact `session.turn-wait-many` summaries, and
  add the unified `niwa wait` CLI command across sessions (`s-...`), Swarm
  missions (`m_...`), workflow runs (`run-...`), and requests (`req-...`).
- Make MCP discovery, host descriptions, and workflow reads lean: fix JSON
  Schema compaction around data and property keys, add compact deterministic
  agent signatures with cross-tool `$defs` deduplication, resolve exact
  multi-name `tool_search` queries with compact default output and a
  `detail: "schema"` pointer, cache one versioned catalog and BM25 index per
  host digest, resolve Cockpit URLs via `surface.resolve`, cap blocking MCP
  waits (`waitCapMs` / `NIWA_MCP_WAIT_CAP_MS`), omit default output and
  contract schemas in `niwa.describe` and `workflow.check` with explicit
  retrieval hints, and back `workflow.runs` with indexed queries.
- Add shared worktree cleanup policy (`WorktreeCleanupPolicy`: `"on-land"`,
  `"always"`, `"keep"`), the pin-aware `git.worktree.cleanup` action, and the
  `cleanupWorktree` helper in `@niwa-labs/flow-code`; lower default daily
  worktree retention from 30 days to 7 days.
- Add the allow-list Linux Bubblewrap (`bwrap`) adapter to `@niwa-labs/sandbox`
  with deterministic manifest flags, closed-path overlap refusals, binary
  network policy, single-path Unix socket bind mounts, and confinement
  metadata; support verified linked project worktrees under a closed
  installation home without opening neighboring homes, and avoid calling
  `realpathSync` on macOS TCC-protected `Library` paths.
- Serve untrusted Niwa Apps through single-use, 30-second, viewer-bound
  `/a/_/frame/<nonce>` opaque-origin sandboxed documents with exact script-hash
  CSP, `no-store`, and `frame-ancestors 'self'`; require a scoped `api` for
  non-owner requests, revalidate idle views and unload on viewer, grant, or
  `viewer.accessRevision` changes, forward Cockpit/host theme preferences to
  `window.niwa.ui.{theme,onTheme}`, and scan Streamdown styles across both
  isolated and hoisted dependency layouts in `@niwa-labs/ui-kit`.
- Add opt-in QuickJS `codemode` support (`PiSessionOptions`) to
  `@niwa-labs/harness-pi` alongside served MCP tools in `niwa-only` mode,
  export `KnownHarnessBlocks`, `ScriptHarnessBlocks`, and browser-pure
  `@niwa-labs/harness/options`, and align `@niwa-labs/harness-ncode` with Ncode
  0.5.0 (`--mode` including custom `config.yaml` IDs, `--prompt`, mode-deferred
  model and thinking-effort defaults, expanded `NcodeSessionOptions` flags, and
  warm-resume change refusals).
- Restrict `@niwa-labs/harness-agy` launches to supported CLI options (removing
  `--agent` and rejecting option-like directory values), create unpersisted
  empty-start `@niwa-labs/harness-claude` SDK sessions with `sessionId` on
  first `ask()` or resume instead of failing on `resume`, and suppress only the
  expected synchronous `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning around
  full-mode query setup while preserving `AskUserQuestion` handling.

## 0.8.1 — 2026-12-14

- Add `basePath` routing across `@niwa-labs/cockpit` and `@niwa-labs/web` so
  Cockpit and published Niwa Apps can run behind a URL path prefix.
- Export embeddable, multi-user-safe `createWebHandler` and `normalizeBasePath`
  with external viewer authentication, scoped APIs, `publicOrigin` CSRF checks,
  and cross-viewer broker isolation.

## 0.8.0 — 2026-12-14

- Replace `@niwa-labs/cockpit-sdk` and legacy `src/cockpit/` modules with
  `@niwa-labs/surface` (`surface.{read,resolve,catalog,explain}`, non-journaling
  `snapshotRead` on `surface.read`, `compose()` plugin ordering) and
  `@niwa-labs/ui` (`UI_MODULE`) across all nine built-in plugins.
- Rebuild Cockpit in a deep-blue theme with four primary sections, full-width
  pinned Studios in the left rail, project scoping, `⌘K` palette, unified Launch
  modal, companion `?mode=pane` layout, local fonts, shared AI chat primitives,
  `'wasm-unsafe-eval'` CSP for WebAssembly diffs, and unified Niwa SVG icons and
  loading glyph (`◈`) across web, brief cards, TUI, and `.mcpb`.
- Add critical-path progress trees with fact-vs-forecast prefill (holding below
  100% until completion, explicit overrun markers, and per-phase historical
  medians) backed by sanitized tool-call and round telemetry without raw inputs
  or paths.
- Add the standalone `niwa tui` terminal client (`@niwa-labs/tui`) with 24-bit
  color and `NO_COLOR` fallback, responsive layouts, synchronized output, SGR
  mouse support, OSC 8 links, Braille activity charts, pool gauges,
  critical-path waterfalls, animated Swarm/session mascots with a `v` demo
  stage, and guaranteed single-shot TTY restore.
- Speed up the CLI with lazy subcommand loading, targeted `describe`, and
  zero-Zod `@niwa-labs/client/lite`; add caller-aware `--human`/`--agent`
  output, new commands (`glance`, `progress`, `tui`, `open`, `statusline`,
  `hook`, `integrate`), MCP profiles with read-only `niwa_open` brief cards and
  Codex `niwa_glance` `UiTree`, and integrations for Claude Code (preserving
  existing `statusLine` via `--wrap`), Codex, Antigravity, OpenCode, `.mcpb`,
  `tmux`, `zsh`, and `starship`.
- Host Niwa Apps in `<iframe sandbox="allow-scripts">` with hashed CSP and a
  `MessagePort` broker (`window.niwa`): apps cannot read browser cookies
  directly, while automatic full access to host-configured `fullAccessPlugins`
  and approved permissions works through the broker alongside own CAS state,
  files, and local workflows; admin and owner-authority actions remain blocked.
- Add subscription quota pools and nested lanes (`session.pool.*`,
  `session.operation.*`), unified execution resilience with Codex rate-limit
  ingestion and structured `Fault` metadata (`retryAfterMs`), and durable
  workflow parking across retries and quota resets.
- Add fast `SessionReading.probe()` across harness adapters, a local SQLite/FTS5
  history cache (`<home>/history-index.db`) with optional accelerator merge,
  `history.readRange`, `session.message.*`, explicit `git.root.*` registry
  (including remote-less repos and unborn branches), and `git.worktree.{pin,unpin}`.

## 0.7.0 — 2026-12-12

- Serve Niwa Apps from `niwa web` under `/a/...` with active-version redirects,
  on-the-fly `.ts`/`.tsx` bundling against shared React and `@niwa-labs/ui-kit`
  modules, an auto-injected `window.niwa` client bridge and `/a/_/niwa.css`
  theme tokens, persistent per-app file storage under `/api/apps/<id>/files`,
  live `/api/sessions/<id>/stream` SSE, metadata-only `kv.changed` journal
  records on KV action writes, reserved `/a` Cockpit routing, and the bundled
  `niwa-apps` agent skill with TypeScript bridge declarations.
- Add dynamic one-shot, recurring, and 5-field cron timers with IANA time
  zones, runtime CRUD and pause/resume controls, firing caps, expiration
  deadlines, owner-scoped quotas, and automatic `timer.fired` workflow trigger
  registration; extend timers with DST-safe `timer.preview`, idempotent manual
  `timer.trigger`, overlap skipping (`timer.skipped`), consecutive-failure
  auto-pause (`error_paused`), and an interactive Cockpit `/timers` UI with
  status filters, inline schedule forms, and live next-run previews.
- Add `runScheduledTurn` and `resolveScheduledSession` helpers in
  `@niwa-labs/flow` supporting fresh, KV-backed dedicated, and target session
  modes with optional Zod output schemas, persistent session launches with
  privilege-checked cross-run control in `@niwa-labs/sessions`, and the
  built-in `scheduled-prompt` workflow triggered by `timer.fired` with optional
  message delivery.
- Add `box: "user-only"` origin-aware workflow sandboxing so verified plugin
  built-ins can run unboxed while user-authored scripts always run boxed with a
  minimal environment and fail closed without a sandbox; enforce a static AST
  guard blocking disallowed imports and host globals before inspection or
  execution, and add a timer filter to `workflow.runs` and Cockpit `/runs`.
- Add `session.overview` for single-call launch discovery (harnesses,
  capabilities, coalesced bounded model lists with per-harness timeouts,
  sandbox profiles, and active session counts), optional `waitMs` inline turn
  waiting on `session.start`, `session.resume`, and `session.send`, and
  explicit `session.compact` support with `pi` RPC compaction and workflow
  handle helpers.
- Forward prompt attachments in non-native `session.ask` and across workflow
  session methods (`ask`, `turn`, `send`, `startTurn`), and raise `pi`'s RPC
  wire line limit to 64 MiB for multi-image payloads.
- Isolate ambient Codex `config.toml` MCP servers, plugins, and ChatGPT apps
  outside `owner` context while keeping Niwa-supplied MCP servers enabled;
  reject Antigravity CLI (`agy`) private `brain` artifact paths and forward
  explicit outer-box extra directories via `--add-dir`; fix `nono` Linux
  availability probing and add opt-in `enableWeakerNestedSandbox` support to
  the `srt` sandbox adapter for unprivileged containers.
- Replace top-level CLI help with a compact command and domain overview with
  `-h`/`--help` scoped help, hide internal and generated actions consistently
  across host, MCP, and CLI discovery, indent nested text output, emit exact
  sizes and explicit `readHint` retrieval pointers on every truncated action
  payload, and prevent Cockpit `SessionSandboxBadge` crashes on large sandbox
  manifest records.

## 0.6.0 — 2026-12-10

- Add a progressive MCP tool catalog with BM25 search (`tool_search`),
  unified dispatch (`tool_call`), dynamic domain instructions built from
  active plugins, and automatic direct exposure for narrow grants and pi;
  compact MCP schemas and omit internal service actions from public
  discovery.
- Compact host, session, history, workflow, and entity action responses
  with strict default page limits, cursor pagination, explicit read-full
  continuation pointers, short stateless transcript locators with
  shared-home deduplication, and honest byte-budgeted session digests.
- Add the Antigravity CLI (`agy`) harness adapter over native ACP with
  session control, cold resume, mid-turn steering, permissions,
  attachments, MCP-backed structured answers, local transcript reading,
  and automatic session detection for `niwa agent attach`.
- Split the bundled agent skill into modular domain skills laid out for
  `npx skills add`, let plugins declare their associated skill in MCP
  instructions and search results, and make `niwa skill install` select
  skills matching the plugins enabled on the running host.
- Classify harness bookkeeping records as metadata across history
  readers, preserve pre-compaction history when replaying durable Ncode
  compaction events, make compaction summaries collapsible in Cockpit,
  and paginate all host plugins in text-mode `niwa status`.

## 0.5.0 — 2026-12-09

- Back core host services and built-in plugins with indexed SQLite tables
  managed through Drizzle migrations, committing state and journal records
  atomically with secure page wiping on delete, and replace the legacy state
  store with a standalone versioned key-value plugin.
- Replace suspending invocation replay with durable-cursor reactive handlers
  across subscriptions, drop unused action interceptors and automatic
  crash-recheck recovery loops, and keep plugin versions stable across code
  edits unless bumped explicitly.
- Drop build-time AST rewriting from workflow scripts in favor of explicit
  step keys and an explicit host client argument, adding multi-channel waits
  with atomic cancellation, clean loop resets onto successor runs, per-branch
  mutation tracking without Git coupling, composable non-blocking requests,
  and stricter resume-point validation.
- Add a host session process pool with idle and capacity eviction, transparent
  cold resumes that preserve grants and context, and step-by-step session
  handles with scoped cleanup; unify live and offline agent streams into an
  in-memory event bus, and move non-native structured answers onto turn-bound
  slots with on-demand answer tool provisioning.
- Add a trial and rollback lifecycle for dynamic plugins that verifies startup
  before activation, rolls back failed updates automatically, and keeps the
  host bootable if a dynamic plugin fails; pin host workspace modules and
  shared runtime libraries to a single copy at startup.
- Isolate Claude Code worker context by default so sessions do not silently
  inherit user settings, hooks, plugins, or MCP servers, resolve home symlinks
  for sandboxed transcript writes, and keep question handling wired across
  permission modes; unify MiniMax Code and Ncode ACP control with updated
  model, variant, and redacted error handling, handle ZCode reply-language
  requests, and mark DeepSeek image attachments unsupported.
- Sanitize sandbox guest PATH against granted directories for agent sessions
  and boxed commands, decouple Git worktree metadata checks from the sandbox
  layer, block privilege-widening Git alternates, and withhold Git metadata
  write access from read-only boxes.
- Lengthen newly issued host tokens to 32 characters, narrow default
  unauthenticated socket permissions, authorize live session streaming, record
  only denied access decisions while cancelling stale approval prompts on
  boot, and reload rotated owner tokens on web and MCP reconnects.
- Cache host action descriptions and the MCP tool catalog to eliminate
  per-call JSON Schema recomputation, suppress repeated denial noise from
  restricted MCP sessions, and bound running-session discovery and MiniMax
  Code runtime lookups to avoid full-table scans.
- Add an inline source viewer for workflow runs and registered versions
  directly from the Cockpit home panel, share canonical action contracts
  across Cockpit bundles, allow granted read-only sessions to inspect runs,
  update ungated built-in workflows in place, and polish Cockpit assets,
  workflow guide examples, and CLI causality output.

## 0.4.0 — 2026-12-03

- Run workflows in a native host service with a single step and wait replay
  layer, call-site lowering across local module imports, and hybrid
  child-process parking so long-running waits release memory and survive host
  restarts without re-executing handlers.
- Revise or reset workflow runs in any active, sleeping, or paused state by
  validating the updated script first, marking the previous run superseded, and
  starting a linked run that inherits completed steps, deadlines, open owner
  questions, live agent sessions, and compatible child runs.
- Separate session conversation lifetime from process attachment so host
  restarts and detached processes preserve conversations for lazy reattachment,
  and transfer live sessions cleanly across workflow revisions while closing
  superseded grants.
- Drive Claude Code directly through the Claude Agent SDK without a third-party
  ACP proxy or runtime patches, with PreToolUse tool allowlist guards,
  empty-start session naming, transcript ask receipts, process-group teardown,
  and a minimal sandbox profile narrowed to the Claude binary.
- Fold unfinished host invocations and wait slots directly from the journal on
  startup, support cancelling waiting invocations, pin built-in plugin versions
  across code updates, and add Cockpit controls for live workflow revision,
  superseded run lineage, and plugin version migration.
- Add Grok Build harness support over ACP and split Ncode into its own harness
  package alongside upstream MiniMax Code.
- Surface MCP server status diagnostics, multimodal image attachments, model
  discovery, session delegation, per-turn cost deltas, and inline Cockpit
  workflow rails, and bundle fingerprinted Cockpit assets with automatic
  release pruning during client installation.

## 0.3.0 — 2026-11-30

- Choose between Niwa's outer sandbox and a harness's own OS sandbox per
  session or per harness default, with clear capability discovery and automatic
  protection against nested sandboxes or unprotected modes.
- Organize sandbox access around a composable profile catalog with stricter
  defaults, token isolation, profile discovery, and clearer diagnostics when a
  sandboxed launch is denied.
- Add DeepSeek Harness support over ACP, including sandbox integration and
  structured answers.
- Standardize turn failure classification across all supported harnesses so
  rate limits, quota exhaustion, authentication errors, overloaded providers,
  and context limits surface consistently for diagnostics and retries.
- Strengthen turn and answer recovery for interrupted, detached, or cut-off
  sessions, including automatic retries when structured answers fail validation.
- Introduce a lightweight host signal system and fast preflight checks before
  session launches and cold resumes to catch broken working directories or
  missing binaries immediately.
- Improve session launch ergonomics across CLI and MCP with richer responses,
  safer working-directory resolution, clearer refusal reasons, and reliable
  handling of interactive permission requests across installed releases.
- Improve ZCode compatibility by preserving the confirmed session model across
  cold resumes, tracking subagent activity so parent sessions stay alive, and
  allowing sessions to enable ZCode's built-in dynamic workflows.
- Refine the web Cockpit with side-by-side session and workflow views, cleaner
  structured answer rendering, and consistent phase and isolation indicators.

## 0.2.0 — 2026-11-27

- Limit an Ncode session to an exact list of built-in tools. An empty list
  removes them all. After every start and resume, Niwa reads back what the
  Ncode build allows and refuses the session if the build cannot enforce the
  list or still offers a tool you left out. A resumed session keeps its own
  list and cannot widen it. Under a list, only the MCP servers you hand to the
  session stay available. Upstream MiniMax Code keeps its default tool set and
  refuses explicit lists.
- Install a copy of Niwa that does not depend on a source checkout, and point
  the installed command at it. Switching back means activating an earlier copy.
  The host keeps running during the switch.
- Let authorized workflows start sessions outside a sandbox. The workflow
  needs an explicit grant, and Niwa checks the isolation of the workflow and
  its parent runs before it starts or restarts such a session.
- Sign in to Claude from the local macOS Keychain inside a sandbox, and pass
  credentials to sandboxed Claude sessions. When Claude fails to start, the
  failure now comes back with a reason.
- Narrow sandbox access. Socket and Git metadata access now covers only the
  session being launched. ZCode can reach its own storage. Pi is found through
  the search path set for it.
- Wait on several session turns at once, cancel a wait that is still pending,
  and read the result of each turn.
- Read Ncode session history that includes tool results Ncode stored outside
  the transcript.
- Cockpit timelines show the current attempt of each step and the activity of
  the sessions a run started. Transcripts show activity as it happens and load
  earlier messages when you scroll up.
- Keep a workflow run paused when the owner paused it while another step of the
  same run is still waiting.
- Explain in the workflow guide when phases are worth using.
- Publish GitHub releases from a version tag.

## 0.1.0 — 2026-11-22

- Use OpenCode v2 with Niwa. Browse its sessions and read their transcripts
  without writing to its history. Start and resume sessions in a Niwa box. They
  share history with the OpenCode installation and follow the box's network
  rules for provider traffic. Discovery checks that the installed version is v2.
  A guide shows how to point an installation at your own provider.
- Override the network allowlist of one harness installation. An omitted list
  inherits the defaults of its kind, and an empty list clears them. One
  installation can also be granted a loopback listener.
- Run Ncode in Niwa-only mode on builds that support it. Resumed sessions keep
  their isolation. Older Ncode builds and upstream MiniMax Code refuse the mode.
- Send requests to granted loopback addresses through the sandbox proxy, and
  keep input backpressure intact for boxed processes.
- Check and update the map of an upstream snapshot's Git ranges from a
  downstream package, with optional generation of script texts.
- Start Niwa from a Bun checkout in the quickstart, and read one combined
  overview of Niwa and Ncode.
- Move the boxed OpenCode bundle to another location without breaking it.

## 0.0.0 — 2026-11-22

First release of the platform.

- Run a local host that writes everything it does to one durable journal. The
  command line, the web Cockpit, the MCP server and the Telegram bot all talk
  to that host. A client can retry a call safely, and a restart picks up where
  the journal left off.
- Control access with grants. Each action declares its effect, and an
  irreversible action needs a rule that names it. The owner can narrow, pause
  or cancel what a run may do, and every refusal is recorded.
- Work with eight kinds of coding agent: Claude Code, the Claude Agent SDK,
  Codex, MiniMax Code, Ncode, OpenCode, pi and ZCode. Each kind declares what
  it can do and what its sandbox needs. One kind can have several
  installations, each with its own home, model and limits.
- Start, resume, ask, message, steer, interrupt and close sessions in any of
  those agents. Niwa tells a message that was never sent from one that may have
  gone through. Restrict a session to Niwa's tools or to an allowed list, hand
  it MCP servers, and watch its progress, pauses and end.
- Read any session's transcript in full, as a digest or as a brief, and search
  across sessions. Records include reasoning, checklists, permission decisions,
  images, inserted text and restarts, and long transcripts load in pages.
- Write workflows as durable TypeScript scripts. Check them, store versions,
  and run them with branches, child runs, deadlines and phase plans. Pause,
  extend, cancel, or recompute a single step. After a restart or a code change,
  a run resumes from the part that did not change. Large step results are kept
  as stored artifacts.
- Build on script libraries for groups, loops, races, judging and waiting;
  worktrees, code review, test-first work and debugging; and blind evaluations
  with rubric grading. Built-in workflows are promoted only after a trial suite
  passes.
- Schedule work with timers and durable sleeps that survive restarts and keep
  daily hours across clock changes.
- Route addressed messages to sessions, ask the owner typed questions with
  options or free text, and hand out tasks that report back with a result.
  Executors are held to the grant of the person who created the task.
- Give long-lived agents an address, an inbox and one main session, and attach
  a session started in a terminal to an agent.
- Confine every session in a box built from its installation's profile, with
  filesystem and network rules. Run commands inside or outside a box, keep
  their output as stored artifacts, and hold secrets back from it.
- Track Git repositories and worktrees, create and remove worktrees without
  losing unmerged work, show each worktree's head and remote, and receive a
  daily offer to clean up.
- Open the web Cockpit for sessions, workflow runs, requests and tasks. Pages
  come from plugins, update live, and guard risky controls. Workflow pages show
  every declared phase and the steps inside it.
- Answer the owner's requests from a Telegram chat, with buttons for choices.
- Extend the host with plugins that add actions, record types, workflows,
  Cockpit pages and agent prompt sections. A plugin file is checked by hash
  before it loads, and a failed update leaves the installed copy in place.
- Distribute the command line under the Niwa Labs scope with an MIT license,
  and document how to run Niwa from source.
