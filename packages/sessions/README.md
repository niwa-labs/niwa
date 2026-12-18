# @niwa-labs/sessions

Session control: start, resume, ask, send, interrupt, reverse requests, the catalog and the list of harnesses, and the registration of harness actions (discovery, confirmation, support, insert reports and permission questions).

The root entry holds the plugins and their factories; `@niwa-labs/sessions/records` holds the records, the typed action references and the pure helpers that other plugins may import.

## Named launch profiles

```ts
const profiles = defineProfiles({
  reviewer: {
    harness: "ncode-work",
    description: "Review a proposed change",
    vendor: "MiniMax",
    context: "isolated",
    options: { ncode: { mode: "explore", prompt: "core" } },
  },
});
```

Pass `profiles` to `sessions` or `defaultComposition`. Start with
`{ profile: "reviewer", prompt: "Review this diff" }`. The profile supplies the
harness and fixes the fields it declares. Supplying a raw model or effort alongside
a profile is an error. Kind-specific options use their normal named block.

`session.overview` lists profile descriptions and cached model counts. Model discovery
runs in the background at startup. Use `harness.models` for pages or `includeModels: true`
for a sample. `harness.models.refresh` retries discovery and retains the previous
snapshot on failure.

`session.list` defaults to managed sessions. Pass `managedOnly: false` for native
history or use `session.get` for diagnostics. `session.sleep` evicts an idle process
and preserves its grant. `session.reopen` reads user, assistant and compaction records
from an ended session into the first prompt of a new session. It requires a working
native reader and permission to read and start. The original process, tool permissions,
and grant stay closed.

`session.turn-wait` accepts a handle directly or under `handle`. A deadline returns
`still-running` while the turn is pending. For complete results from
`session.turn-wait-many`, request `detail: "full"`.

## The box of a session

Every session niwa starts runs in a box of the host's sandbox (`sessions({ sandbox: sandbox({ adapter, profiles }) })`,
srt by default). The box is the host's default (`box`, by default `{ allow: ["project", "toolchains", "git"] }`), what the
start asks for (`session.start { box: { allow } }` adds to it, `{ only }` replaces it), and always the profile of the
installation the session runs on, a temp directory of its own (`TMPDIR`) and the host's socket. The places of every
other installation, of every profile it did not take, the user's keys and niwa's own journal and secrets are closed
to it. A start that names no working directory is not given the host's directory to write. What a start asks beyond
the default is held to the caller's `box.use@<profile>`, `box.read@<path>`, `box.write@<path>` and `box.net@<host>`
rules; a refused box says every reason, and nothing is started. `session.box.manifest` records the box before the
process starts: the request with where each item came from, the paths and their origins, what was closed and left
out, the rules taken, the policy the sandbox applies and the names of the environment.

## Describe the launch environment to the agent

Enable the feature with `environmentContext: {}` in the sessions plugin or default composition. Agent-plugin launches use the same path as direct session launches. The first real turn carries a revisioned snapshot with the working directory, private temp directory, sandbox policy and launch tool configuration. Private filesystem paths, sockets and Keychain services are represented by counts where applicable. The snapshot includes only approved environment variable names. Process environment values, credentials and server configurations stay out of context. Tool declarations in the snapshot describe launch configuration. Sandbox, grants and the adapter enforce access.

An installed host plugin can contribute sections through `SESSION_ENVIRONMENT_CONTEXT` from `@niwa-labs/sessions/records`.

```ts
api.offer(SESSION_ENVIRONMENT_CONTEXT, {
  id: "repository-conventions",
  sections: snapshot => [{
    id: "work-area",
    channel: "turnContext",
    text: `Use the current working directory ${snapshot.cwd} for project files.`,
  }],
});
```

Providers receive a filtered copy of the snapshot. Use trusted static text for system instructions and put the plugin name in `environmentContext.systemProviders` to authorize that role. Section IDs are namespaced by plugin and provider. Sections can declare their ordering tier, require a channel or explicitly permit fallback from system to ordinary input. Installed providers are trusted host code and must keep sensitive data out of their section text. Required failures refuse before dispatch. The journal records the revision, section IDs, selected channels, readiness and dispatch state. Section text is stored as host artifacts.

Claude SDK uses its system append option and needs a real first turn to name a new session. Codex and Ncode deliver ordinary context in the first input and support opening without a turn. Other adapters may opt in by declaring their supported channels. The original provider recipe survives restart. An ordinary cold resume prepares a fresh snapshot and checks the prior sandbox policy with the new private temp directory. Explicit owner recovery prepares a snapshot of the newly authorized launch. An uncertain first dispatch blocks further context initialization until reconciled. A configured system append records the channel selected during preparation. The snapshot describes launch-time configuration. Final runtime model selection, negotiated tools and OS enforcement have independent evidence.

## Authorize MCP tools by turn in a shared Pi conversation

Trusted host code may set `mcpTurnFenceFor` on `defaultComposition` or
`sessions`. The synchronous callback receives
`{ api, caller, stage, harness, profile?, sessionId? }`. Return `true`
for conversations that require a bound turn. Use a host-owned source,
such as the run record for the authenticated run principal, to select a
workflow. The profile and action input can come from the requester.
The policy defaults to leaving existing launches unchanged.

A profile or an idle `session.start({ ..., prompt: "", mcpTurnFence: true })`
can opt in explicitly. Use `host.mcpTurnFenceOf(sessionId)` to read the
mode. It returns `"protected"`, `"legacy"` or `undefined` for an unknown
managed session. To opt in on a legacy conversation, let it finish, put it
to sleep, then call `session.resume({ session: sessionId, mcpTurnFence: true })`
without a prompt. A hot upgrade is refused. Protected sessions retain the
mode on subsequent resumes, including after a host restart. Cold resumes
require a compatible Niwa MCP executable and trusted stdio client.

Before sending each prompt from the shared conversation, call
`host.beginMcpTurn(sessionId)` and associate its returned `{ sessionId, id }`
with the authenticated user. Clear that association when the turn ends,
and call `host.endMcpTurn(turn)` in a `finally` block. An old end call cannot
close a newer turn. Keep authorization at the host and verify exact turn
identity whenever applying rights to a resource. For example, a policy
bound with `host.bindScope(principal, (caller) => ...)` receives the trusted
client's `caller.mcpTurn`. The same caller reaches the action and the object's
authorizer. A policy queried out of band may receive no turn. A protected
policy should deny a missing or unrecognized turn.

Only Niwa's registered MCP server can bind requests. It captures the current
turn at the host, waits for an ordered ping response over the same stdio
stream, and discards requests the client already cancelled. The host checks a
one-use lease again at dispatch. The protected tool catalog contains schemas
from the standing grant and the mode authorizes data and actions per call.
Nested Pi tools use the same path when they invoke the registered Niwa MCP
server. This contract covers that authenticated transport. A host should
keep the dedicated transport credential out of model-visible inputs and
treat the Pi process and its installed extensions as trusted code.

## A failed turn a live harness settled itself

A harness reports `delivery: "delivered"` on a `TurnFailure` when its own process ran the turn
and its protocol settled it as failed, such as Ncode's `turn_failed` with reason `terminal_empty`
after tool calls. Only explicit terminal evidence counts — a named terminal stop reason, a native
turn result, a result marked as an error — never a bare error answer, an unrecognized stop reason,
a timeout or a dropped connection. That word means the prompt was taken in and the turn is over,
so the operation stops at once: it is never resent over its own side effects and never left
`uncertain`. The failure settles terminal, its `session_charge` rows are released, and the
session's next queued turn is admitted in the same step. Provider gate and limit observations from
the same failure still land on their scopes. A failure whose delivery is `unknown` — a crash, a
disconnect, a timeout — keeps its charge and stays `uncertain` until an owner resolves it.
