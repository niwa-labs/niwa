---
name: niwa
description: >-
  Operate Niwa, the owner's local agent host, over MCP (short calls) and CLI (`niwa wait` for
  waiting) to launch, resume, steer, read, and search coding-agent sessions across harnesses (Claude
  Code, Codex, Antigravity agy, pi, mcode, ncode, opencode, zcode), ask the owner typed questions,
  manage tracked tasks, and send addressed messages. Activate whenever Niwa MCP tools (tool_search,
  tool_call, session_start, task_create, request_ask, submit_answer, task_finish) are present and
  needed, when the user mentions niwa, Cockpit, or a Niwa ID (s-, task-, req-, msg-, run-, wf-,
  sub-, tmr-), or when your prompt states Niwa started you. Do not activate for work your own tools
  or native subagents can finish in this turn.
license: MIT
metadata:
  version: "0.9.0"
  category: developer-tools
---

# niwa

`niwa` is the owner's local agent host: one background process owning an append-only journal and exposing typed `<group>.<action>` actions. `niwa skill` prints this base guide (`niwa skill list` shows companion domain skills; `niwa skill install --harness all` installs enabled skills). Where a skill and the live host disagree, the host's schema wins.

## Reach it

- **MCP vs CLI (default split).** Use **MCP for short calls** (discovery, launching, reading, sending messages, status, creating tasks/requests — clean JSON with no shell escaping) and **CLI (`niwa wait` / CLI actions) for waiting and long-running calls**. Blocking wait actions (`session.turn-wait`, `session.turn-wait-many`, `session.turn`, `session.ask`, `session.ask-and-wait`, `workflow.wait`, `swarm.wait`, `task.result`) are disabled on MCP by default so MCP calls never hang or hit client timeouts. Run CLI waits in your shell (or background command) instead of waiting over MCP.
- **MCP (direct mode).** When your session has `<= 20` explicit `visible` public actions (or `catalog: "direct"`), actions appear directly as tools with `.` and `-` written as `_` (`session.start` -> `session_start`).
- **MCP (progressive discovery).** Otherwise you see `tool_search` and `tool_call`, plus `submit_answer` when your session owes an open structured answer and `task_finish` when you hold an assigned open task (both carry live schemas for what you owe):
  - `tool_search` (`{ query?, plugin?, limit?, offset? }`, default `limit: 10`, max `30`) ranks visible actions by keyword or `plugin` domain and returns `{ tools, total, nextOffset?, skills? }`. Load any unread companion skill listed in `skills`.
  - `tool_call` (`{ name, arguments? }`) invokes any visible action by `"group.action"` or `"group_action"`.
- **CLI.** `niwa wait <id...> [--timeout 10m] [--cursor N] [--channel name] [--ignore-requests] [--json]` waits for one or more targets (`s-...` sessions, `m_...` missions, `run-...` workflow runs, `req-...` requests) and returns on the first wakeup. Any host action also runs via `niwa <group>.<action> --field value ...` (e.g. `niwa task.get --id task-3f9a21`). Object/array fields take JSON (`--visible '{"actions":["task.*"]}'`). Flags match exact schema field names (`--input` for `input`; `box` also accepts `--allow <item>` and `--only <item>`). After the action, `--json '{...}'` passes full input (`--json -` reads stdin). Put `--json` *before* the command for machine JSON output: `niwa --json harness.list`.
- **Mandate.** You see only the actions your starter made visible. Never route around that boundary through another surface.
- **Compact responses.** Reads and lists return compact summaries with bounded pages (`limit: 10` or `20`). Follow `nextCursor` via `cursor` with identical filters, pass `detail: "full"` when omitted fields matter, and follow explicit `readHint` / `readFull` pointers (emitted alongside exact `totalBytes` / `totalChars`) to read truncated fields in UTF-8 slices with `offsetBytes` / `maxBytes` (or `beforeBytes` for backward log tails).

## First moves

Once per session, before your first real call:

1. `niwa status` (`niwa.host.status`; `--detail full` for plugin counts) — verify the host is up and check active plugins.
2. Read exact schemas instead of guessing field names: use `tool_search` on MCP, or `niwa --json niwa.describe --names '["session.start"]'` on CLI (1–5 `names` include input/output schemas automatically; with `--prefix session.`, add `--schemas input`).
3. `session.overview` — one compact call for configured harnesses (`agy`, `claude-code`, `codex`, `pi`, `mcode`, `ncode`, `opencode`, `zcode`, etc.), capabilities, available models, sandbox box profiles, and active sessions. Drill down with `harness.get --name <id>` for kind option schemas or `harness.models --harness <id>` to search full model lists.

## Use niwa, or do it yourself

Use `niwa` when the work:
- needs another harness or model (independent review, second opinion, parallel execution);
- needs an asynchronous or durable owner decision (`request.ask`);
- must remain visible to the owner or outlive your session (`task.*`);
- must survive host restarts, run on dynamic timers, or react to journal events (`timer.*`, `workflow.*` — see `niwa-workflows`);
- benefits from a live, interactive web UI served in Cockpit (`app.*` — see `niwa-apps`);
- needs transcripts from other local sessions (`session.list`, `session.read`, `session.search`).

Do it yourself when your own tools or native subagents can finish the job in this session. Keep your private scratch checklist out of `task.create`.

## Sessions

1. **Launch (MCP, fire-and-forget).** Call `session.overview` once to inspect harnesses, models, and box profiles, then call `session.start` over MCP with `harness` and a self-contained `prompt` (goal, files, constraints, expected output — the child sees none of your context; `""` starts idle). Omit `waitMs` so MCP returns `{ session: "s-...", ref, receipt, handle? }` immediately without blocking. Optional: `cwd`, `model`, `effort`, `mode` (`"ask" | "auto" | "full"`), `context` (`"isolated"` default, `"project"`, `"owner"`), `visible: { actions: [...] }`, `tools` (`"all" | "niwa-only" | { allow }`), `schema`, and `operation` (retry key).
2. **Sandbox (`box`).** Sessions run in the host's default box (`project` + `toolchains` + harness profile; shown in `session.overview` or `session.box-profiles`). Pass `box: { allow: ["bun", { write: "../out" }] }` to add within your `box.*` grants, `box: { only: [{ read: "." }] }` to restrict, `"harness"`, or `false` (needs `box.plain`). Sandbox setup refuses overlapping paths where an allowed directory contains a path another profile closes; pick non-overlapping paths.
3. **Wait on turns (CLI only).** After starting or sending fire-and-forget over MCP, wait via CLI (backgrounding the shell command when convenient):
   - `niwa wait s-...` (default `--timeout 10m`, `--json`, `--ignore-requests`; wakes early on open child permission/question requests). Pass multiple IDs (`niwa wait s-1 s-2`) to wait concurrently and wake on the first.
   - If a wait times out, the turn keeps running — run `niwa wait s-...` again. For a specific tracked handle or waiting for *all* of up to 100 handles, use CLI `niwa --json session.turn-wait --session s-... --operation <op> --timeout-ms 600000` or `niwa --json session.turn-wait-many --handles '[...]' --until all --timeout-ms 600000`.
4. **Continue & end.** Reuse `s-...` to preserve context. Over MCP (non-blocking): `session.send` (`message`, optional `attachments`, `track: true` or `schema` for a tracked handle, `into: "turn"` to steer an active turn), `session.turn-send`, `session.resume` (cold-launches if exited, optional `prompt`), and `session.compact` (`{ session, customInstructions? }`, compacts an idle session while provider prompt caches are warm on harnesses that support it, e.g. `pi`). Then wait via CLI `niwa wait s-...`. Blocking single-call variants (`session.turn`, `session.ask`, `session.ask-and-wait`) are CLI-only (`niwa --json session.ask ...`). Stop active work with `session.interrupt`; close with `session.end` (`{ session, reason }`).
5. **Answer child permissions.** Permission prompts and questions from sessions you started route to you. List pending items with `request.open` and settle them via `request.answer` (`{ id, answer }`); unanswered requests leave the child waiting.
6. **List, read & search (including unmanaged sessions across `agy`, `claude-code`, `codex`, `pi`, `mcode`, etc.).**
   - `session.list` (default `limit: 20`, newest activity first; filter by `harness`, `cwd`, `state`, `managedOnly`, `run`, `since`; paginate with `cursor`). Use `session.get` for one managed `s-...` (`detail: "full"` includes healthy MCP servers and belongings) and `session.running` (`all: true` includes unmanaged).
   - `session.read`: defaults to `mode: "digest"` (`budget: 4000` tokens, max `40000`; or `mode: "brief"`). Pass `mode: "full"` for raw records (default `limit: 20`, max `250`; `locators: "edges"` default, `"all"`, or `"none"`), `from` to read forward, `window: { limit, before? }` to slice backward, or follow a truncated entry's `readFull` hint (`atLocator`, `groupIndex`, `field`, `offsetBytes`, `maxBytes`).
   - `session.search`: case-insensitive keyword search (`{ session, query, kind?, limit?, cursor? }`, default `limit: 10`, max `200`) returning snippets and `locator`s.

## Requests (ask the owner)

Call `request.ask` with `to: { kind: "owner" }`, `question` (stable slug, e.g. `"deploy.confirm"`), `input` (`kind`: `"choice" | "multi" | "confirm" | "text" | "form"`, `title`, optional `detail`, `area`, `options`), and optional `deadline` (epoch ms) or `answerPolicy: "owner-only"`.

- Put self-contained context and your recommended option in `title`/`detail`; prefer `choice` over free `text`; group related fields into one `form`. Check repo, session history, and memory before asking.
- Over CLI/MCP, `request.ask` returns `{ id: "req-...", status: "open" }` immediately. Inspect later over MCP with `request.get` (`{ id }`) or `request.list` (defaults to `"open"`, `limit: 20`; pass `status` or `allStatuses: true` for history), wait via CLI `niwa wait req-...`, or cancel via `request.cancel`. To block durably across restarts, ask inside a workflow (`niwa-workflows`).
- Cancelled, expired, or unanswered is neither yes nor no: take the safe path or stop and report.

## Tasks

- **Assigning:** `task.create` (`{ kind, description, text, askedBy, responsible, reportTo, result? }`) issues `task-...`. Track non-blockingly over MCP with `task.get` (returns `status` and settled `outcome`) and `task.list` (defaults to `"open"`, `limit: 20`; `allStatuses: true` for history). To block until completion or read chunked large payloads, use CLI `niwa --json task.result --task task-...` (`--field result --offset-bytes ... --max-bytes ...`; `task.result` is CLI-only by default).
- **Assigned to you (`task-...` in prompt):** Read full instructions via `task.get` (or list owed schemas via `task.assigned`), post milestone progress with `task.report` (`{ task, text, data? }`), and close with **exactly one** of `task.finish` (`{ task, result }` matching schema, or MCP `task_finish`) or `task.fail` (`{ task, reason }`). Never leave an assigned task silent.

## Messages

`message.send` (`{ to, body, task?, replyTo?, includeBody? }`) delivers one-way updates, results, or notices that need no reply (if you need an answer, use `request.ask`). Inspect history with `message.list` (default `limit: 20`; filter by `task`, `to`, `from`, `kind`, `afterSeq`) and `message.get` (`{ id }`, optional `detail: "full"` or chunked `field: "text" | "data"` with `offsetBytes`/`maxBytes`).

## Timers and key-value state

- **Dynamic timers (`timer.*`):** `timer.create` schedules one-shot (`at`), interval (`every`), `daily`, or 5-field `cron` timers (with optional IANA `timeZone`, `missed` / `overlap` policies, `autoPauseAfter`, `maxFires`, `expiresAt`, and `payload` delivered in `timer.fired`). Preview upcoming fire times with `timer.preview`; manage timers via `timer.list`, `timer.get`, `timer.update`, `timer.pause`, `timer.resume`, `timer.trigger` (idempotent via `requestKey`), and `timer.remove`. For scheduled prompts and timer-triggered workflows, see `niwa-workflows`.
- **Versioned KV (`kv.*`):** `kv.get`, `kv.set`, `kv.delete`, and `kv.list` store JSON values by `(namespace, key)` with optimistic concurrency (`expectedVersion`). Action-path `kv.set` and `kv.delete` emit metadata-only `kv.changed` journal records (without logging entry values) so live apps and workflows can react to state changes.

## IDs

Niwa formats IDs as `<prefix>-<hex>`: `s-` session, `task-` task, `req-` request, `msg-` message, `run-` workflow run, `wf-` workflow, `sub-` workflow subscription, `tmr-` auto-named dynamic timer (plus plugin IDs such as `note-`, `com-`, `dec-`, `occ-`, `att-`, `cor-`, `rule-`, `case-`, `edit-`). Never invent an ID. `get` actions accept unambiguous fragments, but always quote full IDs when reporting. Unmanaged sessions use `"<harness> <native>"` or `{ harness, native }`.

## When it does not work

- **Host down** (`niwa status` exits `3` or MCP fails to connect): tell the owner. Do not launch `niwa serve` yourself; continue with local work you can finish directly.
- **Action missing from tools:** outside your `visible` grant. Ask your starter for the action by name; do not work around it.
- **Grant refusal (`denied`):** names the missing masks. Do not retry or vary parameters; narrow `visible`/`uses`/`box` to what you hold or request the grant.
- **Cut-off call / `unknown` outcome:** check `get` or `list` (or retry with the same `operation` key on `repeat-with-key` actions) before repeating `do-not-repeat` calls.
- **`input-invalid`:** inspect the live schema via `tool_search` or `niwa.describe --names` and fix the reported fields.
- **Harness capability refusal** (unsupported `model`, `effort`, `mode`, `structuredOutput`, or `resume`): pick another installation from `harness.list` / `harness.get`.

## Domain skills

Load the matching companion skill when working in these domains:
- **`niwa-apps`** — building, publishing, inspecting, rolling back, and debugging interactive Niwa Apps served by Cockpit (`app.*`, `window.niwa`, `/a/...`, `/apps`).
- **`niwa-workflows`** — durable TypeScript workflow scripts, dynamic timer handlers, and scheduled turns (`workflow.*`, `timer.*`, `ask()`, `session()`, `turns`, `phase()`, event subscriptions).
- **`niwa-rin`** — attaching to and operating the owner's personal agent Rin (`niwa agent attach rin`, `rin.*`).
- **`niwa-memory`** — persistent agent notes, curated pages, consent-aware context, commitments, and delegation (`memory.*`, `commitment.*`, `delegate.*`).
- **`niwa-forge`** — GitLab & GitHub repository watching, pull requests/MRs, CI pipelines, jobs, logs, and review comments (`forge.*`).
