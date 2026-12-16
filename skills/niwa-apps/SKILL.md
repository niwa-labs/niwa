---
name: niwa-apps
description: >-
  Build, update, publish, inspect, roll back, debug, and interact with Niwa Apps — static HTML or
  TypeScript/React interactive web apps served by Cockpit at /a/<id>/ and /apps/<id> with the
  auto-injected window.niwa bridge, persistent app:<id> state and files, and optional bundled
  workflows/*.ts (app.publish, app.list, app.get, app.activate, app.open, app.report, app.remove).
  Activate when creating or editing a dashboard, board, form, launcher, inspector, or interactive
  tool in Niwa, or whenever working with app.* actions, window.niwa, /a/..., or Cockpit /apps.
license: MIT
metadata:
  version: "0.9.0"
  category: developer-tools
---

# niwa-apps

A Niwa App is a **versioned static bundle** served by `niwa web` on the same origin as Cockpit
(`/a/<id>/` standalone, `/apps/<id>` embedded in Cockpit). Apps never run their own server or open
a port: the host gateway already provides authentication, `/api/call` for every permitted plugin
action, multiplexed live SSE over the journal, `kv` state (`app:<id>`), binary file storage, and
sandboxed `workflows/*.ts` execution.

## When to build a Niwa App

Build a Niwa App when the owner benefits from a **live, interactive, or recurring surface**:

- Kanban/task/commitment boards, release checklists, triage queues, or approval forms.
- Live dashboards, metrics charts, CI/PR monitors, session launchers, or journal/run inspectors.
- Interactive viewers over Niwa plugins (`memory.*`, `commitment.*`, `forge.*`, `session.*`,
  `workflow.*`, `rin.*`) or custom app state shared between the owner and agents.

Do **not** build an app for a one-off paragraph answer or a static wall of prose that reads better
directly in chat.

## Four progressive levels

Start at the lowest level that solves the job. Promote only when you genuinely need the next layer.

### Level 0 — Single file or inline HTML

Publish a single `.html` (or `.ts`/`.tsx`) file with `app.publish({ id, file })`, or pass an inline
HTML string with `app.publish({ id, html })` — works even inside a strict sandbox with no
filesystem access.

```html
<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Commitments</title>
<link rel="stylesheet" href="/a/_/niwa.css">
<main id="app" style="max-width:960px;margin:0 auto;padding:24px"></main>
<script type="module">
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
async function draw() {
  const { items = [] } = await niwa.call("commitment.list", { activeOnly: false, limit: 100 });
  app.innerHTML = `<h1>Commitments (${items.length})</h1>` +
    items.map((c) => `<div><span>${esc(c.text ?? c.description)}</span></div>`).join("");
}
niwa.records.on({ types: ["commitment.*"] }, draw);
draw();
</script>
```

### Level 1 — Folder bundle (assets, optional `app.json`, optional `.ts`/`.tsx`)

Publish a directory with `app.publish({ id, dir })` (`node_modules`, `.git`, `.DS_Store` are
skipped; symlinks cannot escape the bundle root).

- **Entry detection:** Explicit `entry` (`app.publish` or `app.json`) wins; otherwise the first
  present file among `index.html`, `index.tsx`, `app.tsx`, `index.ts`, `app.ts`.
- **On-the-fly `.ts` / `.tsx` compilation:** The gateway bundles `.ts`/`.tsx` modules with
  `Bun.build` (ESM, automatic React JSX) and injects Cockpit's import map sharing `react`,
  `react-dom`, `react-dom/client`, `react/jsx-runtime`, `react/compiler-runtime`, and
  `@niwa-labs/niwa/ui-kit` (or `@niwa-labs/ui-kit`). When `entry` is a `.ts`/`.tsx` file, the gateway serves an HTML shell with
  `/a/_/niwa.css` and `window.niwa` that automatically mounts `export default` as a React component
  or calls `export function mount(rootEl)`.
- **Optional `app.json`** (all fields optional):
  ```json
  {
    "title": "PR Review Desk",
    "description": "Queue and run agent reviews on open PRs",
    "entry": "index.tsx",
    "icon": "git-pull-request",
    "pinned": true,
    "external": ["https://cdn.jsdelivr.net"],
    "triggers": [{ "workflow": "sync", "on": ["forge.pr.*"] }]
  }
  ```

### Level 2 — Bundled server logic (`workflows/*.ts`)

Place durable TypeScript workflows (see **`niwa-workflows`**) at top-level `workflows/<name>.ts`
inside the app folder (`*.d.ts`, `*.test.ts`, `*.spec.ts`, and `_*.ts` helpers are ignored).

- On `app.publish`, every workflow is validated via `workflow.check` **atomically before moving the
  active version pointer**; any diagnostic aborts the publish and returns the errors to you.
- Each workflow must declare a single-line `workflow({ description })` (3–60 chars).
- Valid workflows are registered via `workflow.register` (preserving stable `wf-...` IDs per
  `(app, name)` across republishes), exposing `flow.<wf-id>` as an MCP tool for **any agent** and
  mapping `name -> wf-...` into `niwa.app.workflows` so the page can call `niwa.run(name, input)` or
  `niwa.start(name, input)`.
- Optional `triggers` in `app.json` (`[{ workflow, on }]`) install/uninstall event subscriptions
  automatically on publish and removal.

### Level 3 — Escalation to a Niwa plugin

Workflows are durable, sandboxed, and asynchronous (~150–350 ms+ startup). **Boundary rule:**
reads/writes -> host actions; async/multi-step/agent work -> `workflows/*.ts`; **sub-50 ms
synchronous backend computation, external secrets, or external APIs not already covered by a plugin
-> write a regular Niwa plugin (`plugin.install`)**, and keep the UI as a static Niwa App over that
plugin's actions. Never spawn a background server from an app.

## Lifecycle actions (`app.*`) & shared state

App IDs are lowercase slugs starting with a letter (`/^[a-z][a-z0-9]*(?:[-.][a-z0-9]+)*$/`, max 64
chars, e.g. `todo`, `pr-review`, `git.forge`). Versions are content-addressed 64-hex SHA-256 hashes
over sorted bundle paths and bytes.

- **`app.publish`** (`{ id, dir | file | html, title?, description?, icon?, entry?, external?, pinned?, note? }`):
  provide **exactly one** of `dir`, `file`, or `html`. Identical bytes return `changed: false`.
  When called from an agent session, records that session ID as `author` (`niwa.app.author`). Open
  app pages listen for `app.published` and auto-reload to the new version, preserving subpath,
  query, and hash.
- **`app.list`** (`{ includeRemoved?, pinnedOnly?, limit?, cursor? }`, default `limit: 20`, max
  `100`): lists apps with active version, pin state, URLs, and counts.
- **`app.get`** (`{ id, versions?, versionLimit?, includeReports?, reportLimit?, detail? }`):
  returns active `version`/`head`, `url` (`/a/<id>/`), `versionUrl`, `cockpitPath` (`/apps/<id>`),
  `author`, `workflows` map (`name -> wf-...`), persistent `files`, and optionally `versions` and
  runtime `reports` (`detail: "full"` returns unclipped stacks and full file lists).
- **`app.activate`** (`{ id, version }`): moves the active pointer to any existing 64-hex version
  (rollback or restore) without touching `app:<id>` KV state or uploaded files. Open pages reload
  automatically.
- **`app.open`** (`{ id, path? }`): emits `app.opened` so an active Cockpit navigates to
  `/apps/<id>` (optionally at internal `path`, e.g. `"/settings"`).
- **`app.report`** (`{ id, version, kind?, message, stack?, source?, line?, col? }`): records a
  diagnostic (`kind`: `"error"` default, `"unhandledrejection"`, or `"custom"`). The bridge calls
  this automatically on uncaught page errors and unhandled rejections.
- **`app.remove`** (`{ id, purge? }`): soft-removes the app (clears active head, uninstalls
  triggers). Pass `purge: true` to also delete stored bundles, uploaded files, and every KV key in
  `app:<id>`.
- **Shared agent/app state (`kv.*` under `app:<id>`):** Agents read and mutate an app's live state
  using `kv.get`, `kv.set`, `kv.delete`, and `kv.list` with `namespace: "app:<id>"`. Writes emit
  `kv.changed`, updating open app pages subscribed via `niwa.state.on(...)` in real time. State
  and `/api/apps/<id>/files` survive publishes and rollbacks.

## Client bridge (`window.niwa`)

The web gateway auto-injects `window.__NIWA_APP__` and `<script src="/a/_/niwa.js">` first inside
`<head>` on every HTML response — no import or `<script>` tag needed. Link
`<link rel="stylesheet" href="/a/_/niwa.css">` for Cockpit's light/dark theme tokens and clean base
styles. Copy `references/niwa.d.ts` (shipped beside this skill) into `.ts`/`.tsx` apps for exact
TypeScript types.

| Surface | Signature & behavior |
|---|---|
| `niwa.app` | Frozen `{ id, version, title, author?, workflows }` (`workflows`: `name -> wf-...`). |
| `niwa.call` | `call<T>(action, input?)` -> `Promise<T>` via `POST /api/call` (64 KiB body limit). Throws `niwa.CallError` (`window.NiwaCallError`) with `{ status, action?, message }` (400/401/403/409). |
| `niwa.records` | `read(query?)` -> `Promise<BridgeRecord[]>`; `on(query, fn)` or `on(fn)` -> unsubscribe `() => void`. Shares **one** auto-reconnecting `/api/events` SSE stream per page; starts at journal end unless `query.from` is set (replays then tails). `query`: `{ types?, filter?, stream?, from?, where? }` (`types` supports `"group.*"`). |
| `niwa.state` | Scoped to `kv` namespace `app:<id>`: `get<T>(key)`, `set(key, value, { expectedVersion? }?)` -> `{ version }`, `delete(key, { expectedVersion? }?)`, `list(prefix?)` -> `Array<{ key, value, version }>`, `on(fn)` -> unsubscribe (`{ key, value?, version?, deleted? }`). |
| `niwa.files` | Persistent per-app files at `/api/apps/<id>/files` (max 25 MiB each, flat safe filename without `/` or leading `.`): `list()` -> `BridgeFileInfo[]`, `upload(fileOrBlob, name?)` (`Blob \| ArrayBuffer \| Uint8Array \| string`), `url(name)`, `delete(name)` -> `{ deleted }`. |
| `niwa.run` / `start` | `start(name, input?)` -> `{ run }` (`name` from `niwa.app.workflows` or direct `wf-...`). `run<T>(name, input?)` starts and loops short `workflow.wait` calls (never holds one long HTTP request), follows `superseded` revisions, and returns `result` or throws `CallError(409)`. |
| `niwa.sessions` | `start(opts)` -> `{ session, ref?, ... }`; `send(session, text, opts?)`; `read(session, opts?)`; `on(session, fn, { live? }?)` -> unsubscribe (matches `session.*` records; `{ live: true }` also forwards live `{ kind: "frame", channel, data }`); `stream(session, fn)` -> dedicated `/api/sessions/<id>/stream` SSE yielding `{ kind: "record", record }` and `{ kind: "frame", channel, data }`. |
| `niwa.requests` | `open(opts?)` -> `unknown[]` (`request.open`); `answer(id, answer)` (`request.answer`). |
| `niwa.viewer` | `viewer()` -> `{ id, owner, actions: ReadonlySet<string>, can(action) }` (`GET /api/viewer`). |
| `niwa.ui` | `theme` (`"light" \| "dark"`, synced to `documentElement` `data-theme` + `.dark`/`.light`), `onTheme(fn)` -> unsubscribe; `navigate(path)` (syncs route with Cockpit `/apps/<id>?path=...`; listen to `window` `"niwa:path"` `CustomEvent` for back/forward); `openApp(id, path?)`, `openSession(id)`, `openRun(id)`. |
| `niwa.CallError` | Error class (`status`, `action?`, `message`), also on `window.NiwaCallError`. |

## Hard rules & gotchas

- **Never start an HTTP server or bind a port.** Use host actions, `niwa.state`, `niwa.files`, and
  `workflows/*.ts` (or escalate to a Niwa plugin).
- **Never use `localStorage` or `IndexedDB` for persistent state.** `niwa web` rotates its loopback
  hostname on every restart, wiping origin-bound browser storage. Use `niwa.state` for JSON state
  and `niwa.files` for binary files, images, and exports.
- **External CDN libraries work out of the box locally.** Default CSP allows `https:`/`http:`
  scripts, styles, fonts, images, and connections while restricting framing to `'self'`. Only set
  `external` in `app.json` or `app.publish` when you explicitly want to lock external origins down
  to a strict allowlist.
- **Keep state writes meaningful.** Every `niwa.state.set` appends a `kv.changed` journal record.
  Save on submit, toggle, blur, or debounce — never on `mousemove`, scroll, or every keystroke.
- **Respect payload and module limits.** `niwa.call` / `niwa.state.set` share `/api/call`'s 64 KiB
  body cap; put larger uploads or exports in `niwa.files` (up to 25 MiB). Inside `.ts`/`.tsx`
  bundles, `node:*` and `bun:*` imports are forbidden and bare imports are limited to Cockpit's
  shared modules (`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`,
  `react/compiler-runtime`, `@niwa-labs/niwa/ui-kit`); load other libraries via HTTPS ESM URLs or
  `<script>` tags.
- **Escape dynamic text and guard optional fields.** Always escape untrusted strings before
  `innerHTML` (or prefer `textContent` / DOM nodes / TSX). Check `if (niwa.app.author)` before
  enabling a "Message author" button, since owner-published apps may have no session author.

## Visual craft

Treat visual clarity as part of correctness — a working tool that looks cramped or cheap fails the
owner in two seconds.

- **Use `/a/_/niwa.css` theme tokens everywhere.** Build backgrounds, surfaces, borders, text, and
  status indicators from `--background`, `--card`, `--muted`, `--foreground`, `--muted-foreground`,
  `--border`, `--primary`, `--primary-foreground`, `--destructive`, `--radius-*`, and
  `--state-running` / `--state-waiting` / `--state-done` / `--state-failed` / `--state-idle` so the
  app looks native in **both** light and dark Cockpit themes. Never hardcode pure `#000`, purple/blue
  AI gradients, or neon glows.
- **Data, visuals, and actions first.** Open directly onto the live board, table, chart, or
  controls — no marketing hero banner, filler KPI badges, or multi-paragraph prose blocks. Match
  the visualization to the data: compact CSS bars or clean `<table>` for `<= 8` rows, inline SVG
  for icons and small diagrams (never emoji as UI icons, never ASCII box-drawing art), and CDN
  Chart.js or Mermaid only when genuinely warranted (`> 8` points or `>= 4` nodes).
- **Crisp hierarchy and typography.** One compact top bar (title, key status, primary action),
  generous whitespace, one restrained accent color, purposeful grids (avoid cookie-cutter
  3-equal-card rows and `border-l-4` accent cards). Use `var(--font-sans)` for UI copy and
  `var(--font-mono)` with `font-variant-numeric: tabular-nums` for IDs, hashes, counts, and times.
- **Complete states & responsive fit.** Always render clean loading, empty (with clear next
  action), and inline error states (with retry — never swallow `CallError`). Design fluidly with
  CSS Grid/Flexbox so the layout works cleanly both inside Cockpit's `/apps/<id>` iframe (narrow or
  wide) and as a standalone tab at `/a/<id>/` with zero horizontal overflow.

## Mandatory acceptance checklist

Never report a Niwa App finished until all three steps pass:

1. **Publish:** call `app.publish` and confirm the returned `version`, `url`, and (if Level 2)
   registered `workflows` map. Fix any `workflow.check` diagnostics before proceeding.
2. **Open:** call `app.open({ id })` so Cockpit loads and executes the newly published version.
3. **Verify zero runtime errors:** call `app.get({ id, includeReports: true })` (or check
   `app.reported` records) and confirm there are no uncaught `error` or `unhandledrejection`
   reports for the active `version`. If any report appears, fix the bug, call `app.publish` again
   (open pages auto-reload), and re-verify before reporting done.
