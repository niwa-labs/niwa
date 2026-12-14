# Changelog

## Unreleased

- Add `@niwa-labs/surface`, `@niwa-labs/ui`, `@niwa-labs/tui`, and
  `@niwa-labs/adapters`, removing `@niwa-labs/cockpit-sdk`, `COCKPIT_MODULE`,
  `niwa.cockpit.catalog`, and legacy `src/cockpit/` directories across
  built-in plugins (`agent`, `git`, `history`, `messages`, `requests`,
  `sessions`, `tasks`, `timer`, `workflow`) in favor of server-side
  `SURFACE_SOURCE`, `GLANCE_SLICE`, and `SCOPE_ROOTS_PROVIDER` offers plus
  trusted browser `UI_MODULE` packages.
- Add `surface.read` (using the new host-enforced `snapshotRead: true`
  read-only mode that skips operation journaling while preserving
  authorization and denial audits), `surface.resolve`, `surface.catalog`, and
  `surface.explain` with 12 built-in views (`line`, `repo`, `self`, `home`,
  `inbox`, `ops`, `morning`, `ship`, `missions`, `progress` split into active
  execution and workstreams, `brief`, `nudge`), `decisionKey`/ID
  deduplication, bounded LRU caching with access-mutation invalidation,
  audience clamping (`owner`, `delegate`, `model`, `publicLine`), `compose()`
  topological plugin ordering in `@niwa-labs/niwa`, `web.endpoint`,
  `/api/surface/*` and `/api/live` SSE routes, and atomic `<home>/run/web.json`
  (`0600`) discovery recording only origin, path, PID, and start time.
- Add a DAG Critical-Path Method progress engine in `@niwa-labs/surface`
  computing critical-path length, total work, average parallelism, slack,
  tied critical paths, and prioritized zero-slack bottlenecks under
  homogeneous units (`rounds`, `turns`, `steps`, `items`, or `lower-bound`),
  forecast prefill bars from plan or historical medians that hold strictly
  below 100% until completion and switch to explicit overrun markers
  (`! actual/~estimate +delta`) when exceeded, sanitized `session_tool_fact`
  / `session_round_fact` tables and bounded `session.tool.delta` records
  stripping raw tool inputs, paths, and outputs, and per-workflow/per-phase
  historical medians in `@niwa-labs/workflow`.
- Rebuild the Cockpit shell around four primary navigation sections (`home`,
  `inbox`, `work`, `apps`), a left-rail pinned Studios group that opens
  full-width with expand/collapse controls, a `git.root.list` project
  selector, a `⌘K`/`Ctrl+K` command palette, `?mode=pane` embedding, a
  unified Launch modal with `session.overview` and `session.pool.resolve`
  preflight and formatted host/inner sandbox badges, deep-blue light/dark
  palette tokens with locally bundled `Golos Text` and `JetBrains Mono`
  variable fonts, foundation and AI chat UI primitives in `@niwa-labs/ui-kit`,
  unified Niwa SVG brand marks, `/favicon.ico`, and loading glyph (`◈`),
  `'wasm-unsafe-eval'` in trusted Cockpit CSP (`script-src`, without
  `'unsafe-eval'`), and per-module HTTP 500 error recovery when a dev UI
  module fails to build.
- Isolate Niwa Apps served from `@niwa-labs/web` under `/a/<id>/` (and
  read-only pinned `/a/<id>/<digest>/`) in `<iframe sandbox="allow-scripts">`
  with inlined theme CSS, static HTML validation, and a hashed per-document
  CSP (`connect-src 'none'`, SHA-256 script hashes), removing legacy `/a/_/*`
  and on-the-fly `.ts`/`.tsx` compilation; replace direct cookie-backed
  `/api/...` calls with a server-bound `MessagePort` broker (`window.niwa`
  over `/api/app-broker/{rpc,events,close}` with payload/rate limits,
  stale-version write revocation, and crash-loop rollback) that grants
  automatic access to host-configured `fullAccessPlugins` without approval
  prompts alongside explicitly approved permissions, app-scoped CAS `app:<id>`
  KV state, binary file storage (up to 25 MiB), and pinned local workflow
  starts, while hard-blocking admin and owner-authority boundaries
  (`access.*`, `plugin.*`, `niwa.host.*`, `kv.*`,
  `app.{publish,activate,remove,approve}`, `request.answer`,
  `delegate.{decide,revoke}`, `rin.proposal.{approve,reject}`,
  `rin.edit.apply`, `tool_call`, `tool_search`).
- Add `niwa tui` (`@niwa-labs/tui`) with six tabs (`Обзор`, `Ждут меня`,
  `Работа`, `Пулы`, `Свормы`, `Прогресс`), 24-bit cyber-blue truecolor with
  256-color, 16-color, and monochrome (`NO_COLOR`/`--no-color`) fallbacks,
  four responsive breakpoints (`compact`, `stacked`, `split`, `ultra`),
  synchronized output (`\x1b[?2026h`/`l`), SGR mouse clicks and wheel
  scrolling, OSC 8 Cockpit links, Braille activity pulse charts, sub-pixel
  pool gauges, critical-path waterfalls, animated half-block mascots driven
  by active Swarm missions, active/idle scoped sessions, or the
  `sessions.running` slice (excluding `watch.anomalies` alerts) plus a `v`
  demo stage on the Swarms tab, a non-TTY plain-text fallback, and idempotent
  single-shot TTY restoration on exit or signal.
- Add `@niwa-labs/client/lite` (zero-Zod NDJSON client), targeted `describe`
  filtering (`action`, `plugin`, `parts`) with structural Zod catalog digests
  skipping unused JSON Schema compilation, lazy-loaded CLI subcommands,
  global `--human`/`--agent` caller auto-detection, and zero-Zod CLI fast
  paths (`status`, `stop`, `insert report`, direct `--json <action>` calls,
  `glance`, `progress`, `open`, `statusline`, `hook`) alongside `niwa tui`,
  `niwa integrate`, and `connectLite`-backed `niwa skill` discovery; extend
  `niwa mcp` with `--profile text|gui|codex|all` (`niwa_open` 8 KiB brief +
  `ui://niwa/brief/<hash>` HTML card with zero buttons, forms, inputs, or
  mutation actions and a read-only MCP Apps JSON-RPC renderer, plus
  `niwa_glance` linked to `ui://niwa/statusline/default` serving validated
  Codex `UiTree` JSON) and ship integrations under `integrations/` for `agy`,
  `claude` (including `--wrap` statusLine chaining and hooks), `codex`,
  `opencode` (`@niwa-labs/opencode-plugin`), `mcpb`, and
  `tmux`/`zsh`/`starship`.
- Add subscription quota pools (`quotas`), concurrency/lane limits, shared
  burst/overload/transient gates, account-suspension holds, verified quota
  reset backoff, and a SQLite operations ledger in `@niwa-labs/sessions` with
  `session.pool.{list,resolve,summary,operations,probe,release}`,
  `session.operation.{get,cancel,resolve}`, `session.turn-submit`, internal
  workflow/adoption ports, `SESSION_RETRY` policy narrowing, `sessions.pools`
  and `sessions.operations` Cockpit views, and `quotaPool` bindings plus
  structured `TurnFailure` delivery/limit metadata in `@niwa-labs/harness`;
  ingest Codex `account/rateLimits/updated` snapshots and auth-change
  invalidation in `@niwa-labs/harness-codex`, prefer structured ACP quota
  errors in `@niwa-labs/harness-agy`, delegate DeepSeek 5xx statuses through
  `classifyHttpStatus`, and durably park turn-bearing workflow session calls
  and lowered `session.start.<harness>` substeps on `session_operation` waits
  in `@niwa-labs/workflow`.
- Add optional `SessionReading.probe()` across 9 harness reading adapters
  (`claude`, `codex`, `pi`, `agy`, `grok`, `mcode`, `ncode`, `opencode`,
  `zcode`), the `HISTORY_ACCELERATOR` offer in `@niwa-labs/plugin`, a shared
  disposable `<home>/history-index.db` SQLite metadata cache and FTS5 index
  with Reciprocal Rank Fusion accelerator merge in `@niwa-labs/history` and
  `@niwa-labs/sessions`, cross-session `history.search`/`session.search` when
  `session` is omitted, `history.readRange` for incarnation-checked
  rolling-digest transcript snapshots and UTF-8 byte-slice reads, owner-only
  `session.message.{target,send,status}` actions with `messageRev` CAS and
  live-idle quota-admitted dispatch, and structured `CallError`/`Fault`
  propagation (14 fault codes, `retryable`, `currentRev`, `retryAfterMs`,
  `ids`) across `@niwa-labs/core`, `@niwa-labs/host`, `@niwa-labs/client`,
  `@niwa-labs/client/lite`, and `@niwa-labs/web` HTTP responses.
- Add explicit Git root checkout registration
  (`git.root.{register,list,get,resolve,unregister,match}`) and synchronous
  startup `git.roots` reconciliation in `@niwa-labs/git` (supporting
  remote-less local repositories and unborn initial `HEAD` branches without
  filesystem scanning), plus `git.worktree.{pin,unpin}` and atomic `holder`
  pinning on `git.worktree.create` honored by `git.worktree.remove` and
  `worktree-cleanup`.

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
