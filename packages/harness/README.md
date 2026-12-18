# @niwa-labs/harness

The shared session model and the contract every harness kind implements: reading transcripts, controlling a session, injection and an explicit declaration of capabilities. Each harness protocol is translated into this model, and all other logic works only on it.

## Profiles

Every kind declares the profile of its installations (`profile: { status, of(options) }`): the paths a
session needs inside a box, computed from the installation's options (its program, its home with the
sign-in, sessions, configuration and caches) and the hosts of its model. A kind without one does not
register. A profile may `use` the catalog's profiles for what it runs on (`use: ["node"]`) instead of listing their paths; an MCP server's `McpServerSpec.box` is a profile too (inline or by name). `bind` gives each installation its profile, with the hosts the owner names in `net` added.
`profileConformance(binding, { cwd })` runs a session of an installation in a nono box closed to reading
with nothing but that profile; a kind whose installations pass declares its profile `verified`, the others
`admitted`.

## A failed turn the harness settled itself

A `TurnFailure` says how far the prompt got: `not-sent`, `rejected`, `checkpoint`, `interrupted`,
`unknown`, or `delivered` — the live harness ran the turn and its own protocol settled it as
failed. That is explicit terminal evidence only: a named terminal stop reason (`max_tokens`,
`refusal`, `max_turn_requests`, `cancelled`) on the answer to the prompt, a native turn record or
turn result marked failed, aborted or completed with no answer, a terminal protocol event for that
turn (Codex `turn/completed` failed or interrupted, ZCode `turn.failed`, its error result types or
its projection error), a protocol result message marked as an error, or a transcript the harness
wrote holding that turn's error. `deliveredFailure(failure)` stamps `delivered` on such a failure
and leaves a more specific word alone. A kind never stamps it for a bare JSON-RPC error answer, an
unrecognized or missing stop reason, a timeout, a lost connection or a process that died: those
leave delivery unsaid, so an ambiguous turn after tool calls stays for an owner to judge.
