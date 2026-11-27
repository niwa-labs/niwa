# @niwa-labs/sessions

Session control: start, resume, ask, send, interrupt, reverse requests, the catalog and the list of harnesses, and the registration of harness actions (discovery, confirmation, support, insert reports and permission questions).

The root entry holds the plugins and their factories; `@niwa-labs/sessions/records` holds the records, the typed action references and the pure helpers that other plugins may import.

## The box of a session

Every session niwa starts runs in a box of the host's sandbox (`sessions({ sandbox: sandbox({ adapter, profiles }) })`,
srt by default). The box is the host's default (`box`, by default `{ allow: ["project", "toolchains", "git", "build"] }`), what the
start asks for (`session.start { box: { allow } }` adds to it, `{ only }` replaces it), and always the profile of the
installation the session runs on, a temp directory of its own (`TMPDIR`) and the host's socket. The places of every
other installation, of every profile it did not take, the user's keys and niwa's own journal and secrets are closed
to it. A start that names no working directory is not given the host's directory to write. What a start asks beyond
the default is held to the caller's `box.use@<profile>`, `box.read@<path>`, `box.write@<path>` and `box.net@<host>`
rules; a refused box says every reason, and nothing is started. `session.box.manifest` records the box before the
process starts: the request with where each item came from, the paths and their origins, what was closed and left
out, the rules taken, the policy the sandbox applies and the names of the environment.

## Continue a workflow dialogue independently

Use `workflow.inspect` to locate the session and determine which operations need external verification. If the workflow is paused with its original grant still open, explicitly cancel the run and wait for session and grant cleanup. Recovery itself never runs the workflow or cancels it.

1. Read `session.recovery-inspect --session s-…`. It returns the source run and execution, the current version, blockers, and record IDs for ambiguous inputs and unfinished or unsuccessful turns.
2. Check the previous effects against receipts or the external system. Use references to those checks as `evidence` in `session.recover`. Use an operation key of your choice and retain the request for retry.
3. On `accepted`, pass the returned handle fields to `session.turn-wait`. The receipt confirms delivery. The turn result and the external effect have independent lifetimes.

The new process uses the original native session and working directory, the current host's box policy and the new caller's grant. Only the owner may recover. Explicitly choose any Niwa-visible actions or sandbox additions the continuation needs. The old grant tree must be closed first. The original execution can no longer direct or end the new lifetime. The original tool mode and disabled tools are carried forward where the adapter supports them.

The current adapters for recovery are Ncode with a working native turn-status endpoint and Codex with an explicit idle status from the resumed thread. A foreign active turn or an unconfirmed idle state blocks delivery. This coordinates through one Niwa journal writer. Writers outside that host are outside its ownership guarantee.

Replay with the identical operation and request returns a known receipt or an uncertain outcome. A confirmed unsent message can be dispatched again with that key. An uncommitted handoff or possibly sent message requires investigation and is never redispatched automatically. The current implementation records one recovery claim per harness and native ID pair. Administrative claim reset is outside this contract. Recovery requires closed journaled grants, a known working directory, and a boxed launch. Legacy runs that have no recorded execution grant are ineligible.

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
