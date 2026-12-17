---
name: niwa-workflows
description: >-
  Author, type-check, run, inspect, pause, resume, revise, and subscribe durable TypeScript
  workflow scripts on Niwa (workflow.guide, workflow.check, workflow.start, workflow.register,
  workflow.inspect, workflow.runs, workflow.stats, workflow.resume, workflow.revise,
  workflow.install, and CLI `niwa wait` / `workflow.wait`). Activate when writing or debugging a
  multi-step Niwa workflow script, managing a run-..., wf-..., or sub-... entity, orchestrating
  ask(), session(), turns.first/all, or phase() steps, or setting up journal event triggers and
  dynamic timers (timer.*, tmr-...).
license: MIT
metadata:
  version: "0.9.0"
  category: developer-tools
---

# niwa-workflows

Niwa workflows are durable TypeScript scripts where every host action, agent turn, timer, and owner
question is journaled so runs survive restarts and edits without repeating side effects.

## Read `workflow.guide` first

`workflow.guide` is the live language reference and type generator for your grant. Never guess
globals or action signatures:

1. `workflow.guide` (`{}`) returns the compact `section: "overview"` (globals, chapter IDs, action
   group counts, and trigger names).
2. `workflow.guide` with `section: "guide"` (optional
   `names: ["basics", "actions", "registered", "triggers", "events", "replay"]` or `prefix`) reads
   authoring chapters.
3. `workflow.guide` with `section: "actions"` and `prefix` (e.g. `"forge."`, default `limit: 10`,
   max `40`; paginate with `cursor`) browses callable actions and input type names.
4. `workflow.guide` with `section: "declarations"` and `names` (e.g.
   `["task.create", "session.ask"]` or `prefix`) renders exact TypeScript declarations (pass
   `includeGenerated: true` for `flow.*` and `session.start.*`, or `offsetBytes` / `maxBytes` when
   one oversized declaration returns a `chunk`).

## Author, check, and start

1. **Write the script to a `.ts` file.** Default-export
   `workflow({ name?, description?, input?, output?, uses?, on?, emits?, phases? }, async (input, niwa) => { ... })`.
   Globals (`z`, `niwa`, `call`, `ask`, `session`, `sessions`, `turns`, `requests`, `agent`,
   `wait`, `sleep`, `read`, `record`, `emit`, `scope`, `parallel`, `stream`, `race`, `moveOnAfter`,
   `failAfter`, `phase`, `log`, `now`, `random`, `continueAsNew`) require no imports. `input` and
   `output` must serialize cleanly to JSON Schema (no `z.any()`, `z.unknown()`, transforms, or
   `Date`).
2. **Type-check before running.** Call `workflow.check`
   (`{ file, includeSchemas?, section?, limit?, cursor? }`) until `ok: true`. It validates schemas
   and checks every call against `uses` and your grant without executing the body.
3. **Run or register (MCP or CLI).**
   - One-off run: `workflow.start`
     (`{ file, args?, label?, directory?, concurrency?, limits?, allow?, box? }`) returns
     `{ run: "run-...", finished: false }` immediately (omit `wait: true` on MCP and await via CLI
     `niwa wait`).
   - Reusable workflow: `workflow.register` (`{ file, id? }`) issues `wf-...` (passing an existing
     `id` appends a 64-hex source `version` and rechecks dependents) and exposes `flow.<id>`. Run
     via `workflow.start` (`{ id, version?, args?, ... }`); browse with `workflow.list` and
     `workflow.get`.

## Follow, inspect, and measure runs

- **Await settlement (CLI only):** Run `niwa wait run-...` (`--timeout 10m`, `--json`; pass
  multiple IDs to wake on the first) or `niwa --json workflow.wait --run run-... --timeout-ms 600000`
  in your shell/background CLI until the run finishes or pauses (`workflow.wait` is disabled on MCP
  by default; a timeout returns current running `RunStatus` without error).
- **Inspect compactly (MCP or CLI):** `workflow.inspect`
  (`{ run, section?, step?, historical?, includePrompt?, includeArgs?, includeResult?, field?, offsetBytes?, maxBytes?, limit?, cursor? }`)
  defaults to current step attempts (`limit: 10`) and previews for large payloads.
  - Select `section`: `"overview" | "origin" | "status" | "phases" | "steps" | "sessions" | "diagnosis" | "revision"`.
  - Pass `step` for one step attempt, `historical: true` for superseded attempts, `includePrompt` /
    `includeArgs` / `includeResult` for full payloads, or `field` (`"prompt" | "args" | "result"`)
    with `offsetBytes` / `maxBytes` (`1024`–`65536`) to read large fields in UTF-8 chunks.
- **History & metrics:** `workflow.runs` (`{ state?, workflow?, timer?, directory?, since?, limit?, cursor? }`,
  default `limit: 20`) lists runs (`"running" | "paused" | "finished"`). `workflow.stats`
  (`{ id?, compare?, since?, subjectKind?, section?, includeCaveats?, limit?, cursor? }`) reports
  outcomes, clean rate, latency percentiles, token/USD spend, and `section` breakdowns
  (`"workflows" | "versions" | "runUsage" | "agentCalls" | "failures"`).

## Pause, resume, and revise

- **Failures and restarts pause honestly.** A failed step or a step cut off by a host restart
  pauses the run with `choices`. Resolve it via `workflow.resume`
  (`{ run, choice: "retry" | "skip" | "cancel" | "recheck" }`), or replay from a step key,
  branch/scope prefix, or phase title with `workflow.resume` (`{ run, from, detail? }`).
- **Manual pause, hold & stop.** `workflow.pause` (`{ run }`) pauses at the next step boundary;
  `effects: "deny"` (optional `tree: true`) holds new writes while allowing reads. Release with
  `workflow.continue` (`{ run, pause }`). Extend a deadline pause via `workflow.extend`
  (`{ run, by }`); cancel a step/branch prefix or run via `workflow.stop`
  (`{ run, at?, force?, reason? }`) or `workflow.cancel` (`{ run }`).
- **Revise instead of restarting.** To fix a script mid-run, edit the file and call
  `workflow.revise` (`{ run, file }` or `{ run, id, version? | latest: true }`, optional `from`,
  `detail: "full"`). Completed unchanged prefix steps keep their cached journal outcomes without
  repeating side effects, and a new `run-...` supersedes the old one. Never start a fresh run just
  to get past a pause.

## Standing subscriptions vs one-off runs

- `workflow.install` (`{ file | id, description, box? }`) registers an event subscription
  (`sub-...`) that automatically starts a run for future journal records matching the script's
  `on: [...]` header (handler receives `(trigger, niwa)` with `{ id, type, data }`). It starts
  **nothing** now.
- Use `workflow.install` only when the owner explicitly asks for standing automation; to execute a
  script now, call `workflow.start`.
- Inspect subscriptions via `workflow.installation.list` and `workflow.installation.get`; remove
  with `workflow.uninstall` (`{ id: "sub-..." }`).

## Scheduled timers and scheduled turns

- **Dynamic timers (`timer.*`):** When the `timers` plugin loads before `workflow`, `timer.fired` is
  automatically registered as a workflow trigger. Schedule one-shot (`at`), interval (`every`),
  `daily`, or 5-field `cron` timers with `timer.create` (optional IANA `timeZone`, `missed` /
  `overlap` policies, `autoPauseAfter`, `maxFires`, `expiresAt`, and `payload`), preview upcoming
  fire times with `timer.preview`, trigger manually with `timer.trigger`, and filter triggered runs
  via `workflow.runs({ timer })`.
- **Built-in `scheduled-prompt`:** When `timers`, `kv`, and `sessions` are installed, Niwa registers
  a built-in workflow on `timer.fired` for timers carrying
  `payload: { kind: "niwa.scheduled-prompt", prompt, sessionMode?: "fresh" | "dedicated" | "target", targetSession?, sessionKey?, compactBeforeTurn?, notifyTo?, ... }`,
  delivering recurring agent prompts without a custom script.
- **SDK helpers (`@niwa-labs/niwa/flow`):** Custom timer-driven scripts can import `runScheduledTurn` and
  `resolveScheduledSession` from `@niwa-labs/niwa/flow` to run fresh, KV-backed dedicated, or target
  session turns (freeform string by default, or typed Zod output when `schema` is supplied).

## Script rules that break most often

- **Label durable steps.** Pass an explicit short `{ label }` (or `{ key }`, or first-arg key on
  `wait(key, ...)` / `wait.any(key, ...)` / `sleep(key, ...)`) on every step whose result must
  survive script edits. Duplicate keys in one branch fail.
- **Declare and enter phases cleanly.** When work has distinct stages, declare
  `phases: [{ title: "Review" }, { title: "Fix", detail?: "..." }]` in the `workflow(...)` header
  and call `phase("Review")` in the body. Phases belong to the active branch (`parallel` branches
  track phases independently); steps take no `phase` option.
- **Keep replay deterministic and sandbox-safe.** Use `await now()` and `await random()` instead of
  `Date.now()` and `Math.random()`. Perform zero direct filesystem, child-process, or network I/O in
  the script body — call host actions instead. Under origin-aware sandboxing (`box: "user-only"`)
  and strict user-script policy (`userScriptPolicy: "strict"`), non-builtin scripts always run boxed
  and fail `workflow.check` statically on disallowed imports (only `zod`, `@niwa-labs/niwa/flow`,
  `@niwa-labs/niwa/flow-code`, `@niwa-labs/niwa/flow-eval`, `@niwa-labs/niwa/script`, and
  `@niwa-labs/niwa/<module>/records` or `/flow`, `@niwa-labs/<pkg>/records` or `/flow` are permitted), dynamic `import()` / `import.meta` /
  `.constructor`, or host globals (`Bun`, `process`, `fetch`, `require`, `eval`, `Function`,
  `globalThis`, etc.).
- **Keep scratch/exchange dirs out of harness private dirs.** Place workflow scratch or
  file-exchange directories in a project directory or `/tmp`, never inside a harness's private
  artifact/brain directory.
- **Keep `uses` minimal and literal.** List only string-literal action masks the script calls
  (`uses: ["task.*", "niwa.records.read"]`). Include `niwa.records.read` for `wait()` and
  `read.records()`, `agent.tell` for `agent(...).tell()`, `session.start.<harness>` / `session.ask`
  / `session.compact` / `session.end` / `session.turn-*` for sessions, and `box.*` rules
  (`box.harness`, `box.plain`, `box.use@...`, `box.write@...`) for non-default boxes.
  (`ask.confirm`/`choice`/`text`, `requests.*`, `emit`, `sleep`, `now`, and `random` need nothing in
  `uses`.)
- **Pick the right agent primitive:**
  - *Single structured turn:*
    `await ask({ harness, schema, label, cwd?, worktree?, box?, visible?, model?, effort?, mode? }, prompt)`
    runs one turn and closes the session. Always pass a `schema` when branching on the answer.
  - *Multi-turn session:* `const s = session({ harness, box, label })`, run
    `await s.ask(prompt, { schema, attachments?, label })`, `await s.turn(...)`, or
    `const turn = await s.send(prompt, { attachments?, ... })` / `s.startTurn(...)`, compact an idle
    session while prompt caches are warm via `await s.compact({ customInstructions?, label? })`, and
    finish with `await s.end()`.
  - *Parallel turns across sessions:* start turns (`const a = await s1.send(p1)`), then
    `await turns.first([a, b], { timeout })` or `await turns.all([a, b], { timeout })` for one
    group deadline returning `{ done, pending, timedOut }` without disturbing pending turns
    (include `"session.turn-wait-many"` in `uses`).
- **Reach persistent agents and the owner:** `await agent("rin").tell(text, { label })` queues an
  inbox message (`"agent.tell"` in `uses`). `await ask.confirm(title, opts)`,
  `await ask.choice(title, options, opts)`, and `await ask.text(title, opts)` (or non-blocking
  `requests.create` / `wait` / `cancel`) ask the owner and wait durably across host restarts.
