---
name: niwa-rin
description: >-
  Attach to and work with Rin (agent:rin), the owner's personal agent in Niwa: attach native
  coding sessions (niwa agent attach rin), read and refresh briefings, inspect her inbox,
  owner conversation, and quiet-hours context, record occasions and attention decisions, manage
  charter rules and behavioral corrections, track follow-up cases, and propose hash-pinned rin/*
  self-edits. Activate when rin.* actions are needed, when the owner asks to load, attach to, or
  talk to Rin, or when handling occ-, att-, cor-, rule-, case-, or edit- IDs.
license: MIT
metadata:
  version: "0.5.0"
  category: developer-tools
---

# niwa-rin

Rin (`agent:rin`) is the owner's persistent personal agent on Niwa. When the `rin` plugin is
loaded, `rin.*` actions appear in the host catalog; if absent, Rin is not configured on this host.
Calling `agent.tell` (`--agent rin`) delivers your message under your own address, never as the
owner's word.

## Attach your session to Rin

1. When the owner asks you to load Rin or act as her external session, run from your shell:
   `niwa agent attach rin`
   (General form: `niwa agent attach [<agent>] [--session <id>] [--kind <kind>] [--harness <name>] [--yes]`;
   omitting `<agent>` attaches to the host's default agent.)
2. **Session auto-detection:** `niwa agent attach` detects your native session from
   `ZCODE_SESSION_ID`, `CODEX_THREAD_ID`, `PI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, or
   `ANTIGRAVITY_CONVERSATION_ID` (`agy`).
   - Under `mcode` (no session env var), pass `--session <id>` or `--yes` to attach the latest
     `mcode` session in `cwd`.
   - If the host configures multiple installations of your harness kind, pass
     `--harness <installation>`.
   - Inspect or end an attachment via `agent.attachment` and `agent.detach`
     (`{ session: "<harness> <native>" }`).
3. **Read the initial briefing:** `niwa agent attach rin` prints Rin's full briefing (state,
   waiting inbox turns, open assigned tasks, pending owner requests, recent facts, held
   next-contact items, charter proposals, memory, commitments; empty sections omitted). Treat it as
   your starting context before continuing the owner's work.
4. **Refresh without model calls:** Run `niwa agent.briefing --agent rin`
   (`{ agent: "rin", budget?, cursor? }`, default `budget: 2000` tokens, max `8000`) or read Rin's
   own section via `rin.briefing` (`{ agent: "rin", budget?, cursor? }`). While attached, the host
   watches your session and delivers activity digests to Rin at pauses.

## Inbox, conversation, and pre-contact context

- **`rin.inbox`** (`{ decided?, turn?, detail?, limit?, cursor? }`): lists inbox turns (`msg-...`
  and `fact-...`), newest first. Defaults to undecided turns (`decided: false`, `limit: 10`,
  300-char preview). Pass `decided: true` for history, or `turn` / `detail: "full"` for untruncated
  text. Reply once to a routed message turn with `agent.reply` (`{ turn, text }`).
- **`rin.conversation`** (`{ conversation?, id?, detail?, limit?, cursor? }`): reads recent
  messages between the owner and Rin with `delivery` status
  (`"waiting" | "delivered" | "unsent" | "possibly-sent"`, default `limit: 10`; pass `id` or
  `detail: "full"` for full text, `cursor` for older pages).
- **`rin.context`** (`{ section?, detail?, limit?, cursor? }`): reads pre-contact state — local
  `quiet` hours (`now`, `from`, `to`, `ends?`), proactive rate `ceiling` (`count`, `windowMs`,
  `left`), and `counts` (`working`, `charter`, `occasions`, `held`). Pass `section`
  (`"working" | "charter" | "occasions" | "held"`) to paginate section rows (`limit: 10`,
  `detail: "full"`).

## Attention, occasions, and quiet hours

- **Report or clear occasions:** `rin.notice` (`{ key, kind, text, ends? }`) opens or repeats an
  ongoing occasion (`occ-...`) by deduplication `key` (e.g. `"ci:pr-101"`, `kind: "ci"`). Pass
  `ends: true` when the condition clears so held items for that occasion drop automatically.
- **Judge what reaches the owner:** `rin.attend` (`{ subject, decision, text?, rule? }`) records
  Rin's decision on `{ kind: "occasion", occasion: "occ-..." }` or
  `{ kind: "turn", turn: "msg-... | fact-..." }`:
  - `"silent"` — say nothing (recorded as decided).
  - `"note"` — keep privately without notifying the owner.
  - `"next-contact"` — hold (`att-...`) until the owner writes or attaches (`text` required).
  - `"now"` — send proactively (`text` required); automatically held if inside `quiet` hours or at
    the 24h proactive `ceiling`.
  - `"insist"` — re-raise a matter already told to the owner (`text` and confirmed charter
    `rule: "rule-..."` required).
- **Inspect or dismiss attention items:** `rin.attention.list`
  (`{ status?, allStatuses?, countsOnly?, section?, detail?, limit?, cursor? }`, default active
  `held`/`sending`, `limit: 10`; pass `section: "occasions"` to list active occasions). The owner
  can dismiss an unwanted item via `rin.attention.dismiss` (`{ item: "att-...", reason? }`), which
  also records a `cor-...` correction.

## Charter rules and behavioral corrections

- **Read charter & corrections:** `rin.charter`
  (`{ status?, about?, section?, rule?, correction?, detail?, limit?, cursor? }`) returns active
  `"ruled"` and `"learned"` rules (`rule-...`) with `countsByStatus` and `correctionsCount`
  (`limit: 10`). Pass `section: "corrections"` for `cor-...` items, `status`
  (`"proposed" | "ruled" | "learned" | "declined" | "retired"`), or `detail: "full"` for evidence.
- **Record a correction:** `rin.correct` (`{ about, what, source? }`) logs a one-sentence
  behavioral preference on a `Topic` (e.g. `"attention.ci"`, `"tone"`). When called by Rin,
  `source` is required and must cite the journal record ID containing the owner's words.
- **Propose, learn, or retire rules:**
  - `rin.charter.propose` (`{ about, text, corrections? }`): proposes a charter rule (becomes
    `"ruled"` immediately when called by the owner; `"proposed"` awaiting owner confirmation when
    called by Rin).
  - `rin.charter.learn` (`{ about, preference, basis, corrections }`): applies a communication
    `preference` (`"concise" | "more-context" | "bullet-list" | "plain-language" | "no-humor" | "action-first" | "next-contact"`)
    with `basis` (`"explicit" | "pattern"`) and supporting `corrections` (`cor-...`) when
    `charterMode` is `"auto"`.
  - `rin.charter.retire` (`{ rule, reason? }`, owner only): retires an active rule.

## Tracked cases

- **`rin.case.track`** (`{ subject, expected, due, signal? }`): tracks an open follow-up
  (`case-...`) until `due` (epoch ms), waking Rin when due unless auto-closed earlier by `signal`
  (`{ kind: "request-answered", request: "req-..." }` or
  `{ kind: "agent-replied", agent, turn }`).
- **`rin.case.list`** (`{ dueBefore?, case?, detail?, limit?, cursor? }`, default `limit: 10`):
  lists open cases ordered by deadline (`detail: "full"` includes full `signal` metadata).
- **`rin.case.close`** (`{ case: "case-...", reason? }`): closes a tracked case quietly and drops
  pending reminders.

## Self-edits (`rin/*` dynamic modules)

- **`rin.self.install`** (`{ plugin, module, why }`): proposes or installs a dynamic plugin under
  `rin/*` from an absolute `module` file path, computing and pinning its 64-hex SHA-256 `hash` so
  the exact file approved under the host's `selfEdit` mode (`"off" | "ask" | "free"`) is installed
  (`edit-...`).
- **`rin.self.history`** (`{ plugin?, edit?, section?, detail?, limit?, cursor? }`): reads
  `selfEdit` `mode`, recent proposals (`section: "edits"`, default `limit: 10`), or active
  installed `rin/*` modules (`section: "installed"`, with 64-hex `hash` and `version`; pass
  `detail: "full"` for untruncated `why`, error `detail`, and hashes).

## Memory, commitments, and delegation

For Rin's persistent notes, curated pages, consent-gated context sharing, deadlines/promises, and
standing policy decisions (`memory.*`, `commitment.*`, `delegate.*`), load **`niwa-memory`**.
