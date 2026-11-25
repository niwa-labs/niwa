# @niwa-labs/workflow

Durable workflows: the runner, the static check, the registry and store, branch scopes, and candidate versions.

A workflow is a script that niwa runs in a disposable process and answers call by call, so a run
survives the death of the host and resumes from its journal. Registered versions keep a copy of
their source under the home. Plugins hand it scripts of their own through the `BUILTIN_WORKFLOW`
offer.

The module reads the record types and the offers of the plugins installed before it, so install
`timers` and every plugin that offers a built-in workflow ahead of `workflow()`.

The `./records` entry exports the records, the action references and the pure readers of runs,
installations and versions, for plugins that read workflows without importing the module itself.

## Diagnose a run

`workflow.inspect` includes `diagnosis` alongside its existing timeline. It identifies the current execution, the driving state or pause, the journal record that supports it, and the relevant failed step when available. Its `uncertainEffects` includes earlier executions and nested steps so superseding an execution does not erase unresolved writes. Entries report ambiguity at the journal boundary. Consult the external system or a durable receipt to resolve it.

Watch remains the detector of silence and repetition. The opt-in Retry plugin continues to schedule retries for adapter-confirmed rate limits. For an independent continuation without replaying workflow steps, use the original session's recovery actions. This adds a recovery path with a fresh grant. The existing workflow retry and revision actions remain operator-directed controls with their existing contracts.
