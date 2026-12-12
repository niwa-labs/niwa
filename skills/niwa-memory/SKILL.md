---
name: niwa-memory
description: >-
  Read, write, curate, consolidate, and share persistent agent memory notes and pages, track
  commitments with deadlines, and recall or record delegated policy decisions on Niwa (memory.*,
  commitment.*, delegate.*). Activate when storing or searching durable conclusions across sessions,
  curating memory pages, querying consent-gated owner context, managing promises or follow-up
  deadlines (com-...), or recalling, deciding, and revoking policy decisions (dec-...).
license: MIT
metadata:
  version: "0.7.0"
  category: developer-tools
---

# niwa-memory

Niwa separates lasting agent state into three plugins sharing this skill: **`memory`** (notes,
pages, top-layer briefings, consent-gated sharing, consolidation), **`commitments`** (promises and
deadlines), and **`delegate`** (reusable policy decisions on requests).

## Notes, search, and top-layer briefing (`memory.*`)

Every agent has its own memory (`memory` defaults to the calling agent; the owner may target any
agent's memory). `project` takes an absolute directory path (canonicalized automatically); `at`
reads historical state as of a journal sequence number.

- **Write or corroborate (`memory.note`):** `{ memory?, text, detail?, about?, project?, source? }`.
  - `text` (`<= 1000` chars): one self-contained conclusion.
  - `detail` (`<= 4000` chars): private backing evidence kept home (never shared externally).
  - `about`: `"work"` (default) or `"owner"`.
  - `source`: `{ kind: "inferred" }` (default), `{ kind: "owner" }`,
    `{ kind: "session", session: "<harness> <native>", from?, upto }`, or
    `{ kind: "record", record }`. Matching existing conclusions corroborate (`corroborated: true`)
    instead of creating duplicates.
- **Search (`memory.search`):** `{ memory?, query, project?, kind?, about?, limit?, at? }` (default
  `limit: 10`, max `50`) ranks live notes, curated pages, and attached session digests (`kind`:
  `"note" | "page" | "session"`).
- **List vs full read (`memory.list` / `memory.get`):**
  - `memory.list`
    (`{ memory?, project?, about?, topOnly?, confirmed?, includeDetail?, at?, limit?, cursor? }`,
    default `limit: 10`, max `100`) returns compact `NoteSummary` previews omitting `detail`
    (`hasDetail: true` flags its presence; authorized home readers can pass `includeDetail: true`).
  - `memory.get` (`{ memory?, note: "note-...", at?, field?, offsetBytes?, maxBytes? }`) reads the
    full `NoteView` (`text`, `detail`, `source`, `status`, `confirmed`, `sources`, `top`, `pinned`,
    `revision`, `seq`). To slice oversized fields in UTF-8 chunks, pass `field: "detail" | "text"`
    with `offsetBytes` and `maxBytes` (`1024`–`65536`; `offsetBytes`/`maxBytes` require `field`).
- **Confirm, correct, retract, or erase:**
  - `memory.confirm` (`{ memory, note }`, owner only): marks a note as authoritative owner word.
  - `memory.correct` (`{ memory?, note, text, detail? }`): writes a new revision of `text` (and
    optional `detail`).
  - `memory.retract` (`{ memory?, note, reason? }`): marks an outdated note `"retracted"` while
    keeping journal history.
  - `memory.erase` (`{ memory?, note }`): permanently wipes `text` and `detail` across SQLite
    tables, historical revisions, and the FTS5 index so it is never shown, searched, or shared
    again.
- **Top briefing layer (`<= 4000` chars):** `memory.lift` (`{ memory?, note }`) pins a note into
  the top layer; `memory.drop` (`{ memory?, note }`) unpins it while leaving it searchable;
  `memory.top` (`{ memory?, project?, includeNotes? }`) reads the top layer (`memory.brief`
  `{ agent }` builds the `AGENT_BRIEFING` section).

## Curated pages (`memory.page.*`)

Pages organize live `note-...` references by position without duplicating note text:

- `memory.page.write` (`{ memory?, page, title, project?, revision? }`): creates a page or updates
  its title/project (pass `revision` for optimistic concurrency).
- `memory.page.item.put` (`{ memory?, page, item, note, position, context?, revision? }`): places
  or updates a live note at non-negative integer `position` with optional `context`.
- `memory.page.item.remove` (`{ memory?, page, item, revision? }`): removes a placement by `item` id.
- `memory.page.list` (`{ memory?, project?, limit?, cursor? }`, default `limit: 20`) lists pages;
  `memory.page.get` (`{ memory?, page, item?, at?, limit?, cursor? }`, default `limit: 20`) reads a
  page and its resolved live notes.

## Consent-gated context and consolidation

- **Ask a memory (`memory.context`):**
  `{ memory, query, purpose, for?, project?, includeDetail?, limit?, at?, cursor? }` (default
  `limit: 5`, max `20`).
  - Enforces project isolation (notes from other projects are invisible) and owner privacy:
    matching `about: "owner"` notes without standing share permission are omitted from `items` and
    listed in `withheld` (`{ note, reason: "about-the-owner", status: "asked" | "refused" | "not-asked" }`),
    asking the owner once per `(note, revision, addressee, purpose)`.
  - Follow `nextCursor` via `cursor` (with identical filters) to paginate remaining `withheld`
    items at the pinned `at` journal sequence without firing duplicate owner share requests.
    Passing `at` directly performs a non-interactive historical read that never prompts the owner.
- **Manage standing share rules (`memory.share`, owner only):**
  `{ memory, note, for, purpose?, allowed }` grants (`allowed: true`) or revokes (`allowed: false`)
  standing permission to share an owner-scoped note with address `for` (omit `purpose` to cover all
  purposes).
- **Consolidate (`memory.consolidate`):** `{ memory?, section?, limit?, cursor? }` (default
  `limit: 10` per section) merges duplicate notes, lifts corroborated/confirmed notes into the top
  layer, drops excess unpinned top notes, and retires stale single-source unconfirmed notes.
  Returns `counts` plus bounded `merged`, `lifted`, `dropped`, and `retired` slices; follow
  `nextCursor` via `cursor` (or target one `section`: `"merged" | "lifted" | "dropped" | "retired"`)
  to paginate the stored consolidation receipt without re-running consolidation.

## Commitments (`commitment.*`)

- **Make a commitment (`commitment.make`):** `{ text, description?, to, party?, due?, basis? }`
  creates `com-...`, notifying agent `to` when `due` (epoch ms) arrives.
  - `party: "self"` (default) opens immediately (`status: "open"`).
  - `party: "owner"` requires the owner's word: it opens immediately when called by the owner, or
    when `due` is omitted and `basis: { kind: "owner-words", record }` cites a journal record
    containing the owner's words; otherwise it enters `status: "proposed"` and asks the owner to
    confirm.
- **Complete or cancel:** `commitment.done` (`{ id: "com-...", note? }`) marks an `open`, `due`, or
  `missed` (`"kept-late"`) commitment done. `commitment.cancel` (`{ id, reason? }`) cancels an
  active commitment (the owner may cancel any; an agent may cancel only its own `self` or
  `proposed` commitments).
- **Inspect:** `commitment.list` (`{ status?, activeOnly?, to?, limit?, cursor? }`) defaults to
  active (`proposed`/`open`/`due`) commitments (`activeOnly: true`, `limit: 20`); pass
  `activeOnly: false` or an ended `status`
  (`"kept" | "kept-late" | "missed" | "cancelled" | "declined"`) for history (do not combine
  `activeOnly: true` with an ended `status`). `commitment.get` (`{ id, detail? }`) previews `text`
  (240 chars) in summary mode; pass `detail: "full"` for untruncated `text`, `basis`, `endedBy`,
  and `note`. `commitment.briefing` (`{ agent, budget?, limit? }`) renders active commitments for
  agent briefings (default `limit: 5`).

## Policy delegation (`delegate.*`)

- **`delegate.recall`** (`{ question, input, asOf? }`): checks for an active standing decision
  matching `question` and `input` (scoped to `input.area`), returning `{ found: false }` or
  `{ found: true, answer, area, decision: "dec-..." }`.
- **`delegate.decide`** (`{ request: "req-...", area, answer, grounds? }`): settles an open request
  within a granted policy `area`, citing supporting `grounds` (note, rule, or record IDs) and
  recording `dec-...`.
- **`delegate.decision.list`** (`{ area?, kind?, includeRevoked?, id?, limit?, cursor? }`, default
  `limit: 20`): lists active decisions (`kind`: `"owner" | "agent" | "judge"`); pass
  `includeRevoked: true` for revoked entries or `id` to read full `question`, `answer`, and
  `grounds`.
- **`delegate.revoke`** (`{ decision: "dec-...", reason? }`, owner only): revokes a standing
  decision so future requests stop recalling it.
