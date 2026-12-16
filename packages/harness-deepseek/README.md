# @niwa-labs/harness-deepseek

DeepSeek Harness (`dsh`, `@deepseek-ai/dsh`) is an external agent that speaks the **Agent Client
Protocol v1** — JSON-RPC 2.0 over the lines of a child's stdio. The control side starts
`dsh --profile acp`, whose patch (`packages/bundle/acp-app/cordis.patch.yml`) mounts the bridge of
`@deepseek-ai/dsh-acp`. That bridge registers `initialize`, `session/new`, `session/resume`,
`session/prompt`, `session/cancel`, `session/close` and `session/set_config_option`.

DeepSeek keeps the history in its own journal and restores it by native ID. Niwa records the
ID binding, launch parameters, delivery receipts, and turn outcomes.

## Finding an installation

The program is `dsh`, and it is found on the `PATH`. `DSH_BIN` points at it when the environment
says so, and it wins over the `PATH`.

```sh
export DSH_BIN=/absolute/path/to/dsh
```

The home is `$DSH_HOME` when the environment names one, else `~/.dsh` — the two are the whole of
what the harness itself resolves its home from. The home holds the profiles it boots, the sessions
it persists, its cache and the credentials file beside them.

```sh
export DSH_HOME=/srv/dsh
```

**Compatibility is settled by the handshake, not by a version.** The version of the CLI and the
version of the protocol are two different things, and only the handshake says which protocol a
build speaks: the kind names no major version it requires, and a peer that answers another
protocol version is refused by name before a session is asked for.

### Registering an installation

In the host composition, register DeepSeek in the instance registry passed to
`defaultComposition({ home, harnesses })`.

```ts
import { deepseek, HarnessInstanceRegistry } from "@niwa-labs/niwa";

const harnesses = new HarnessInstanceRegistry();

// One installation at its default home.
harnesses.register(deepseek({ id: "deepseek" }));

// One installation at a home of its own, with the program it runs.
harnesses.register(
  deepseek({
    id: "deepseek-review",
    home: "/srv/dsh-review",
    binary: "/absolute/path/to/dsh",
  }),
);
```

The kind itself is registered in the registry of kinds, so the finding proposes it like any other:

```ts
import { deepseekKind } from "@niwa-labs/harness-deepseek";

kinds.register(deepseekKind);
```

### Connecting to the existing finding

The kind brings its own detection, so the existing finding of Niwa needs nothing for it: the
program is looked for on the `PATH` (or at `DSH_BIN`), and the home is read from the environment.
A kind whose binary is nowhere is named in `missing`, with the reason.

## Capabilities

| Ability | State | Why |
|---|---|---|
| `control.start` | admitted | `session/new` names the session |
| `control.resume` | admitted | `session/resume` brings the session back by its native id |
| `control.send` | admitted | `session/prompt` is a full request, so its answer ends the turn |
| `control.interrupt` | admitted | `session/cancel` is the prompt-owned cancellation path |
| `control.ask` | admitted | with no structured output of its own, a session is asked by a request and answers through niwa's `submit-answer` action (the niwa MCP server it is given), as pi's does |
| `control.launch.model` | admitted | the model is a config option of the category `model` |
| `control.structuredOutput` | unsupported | a turn ends with a stop reason, never with a value that passed a schema |
| `control.launch.effort` | unsupported | the bridge serves a `reasoning_effort` option, but Niwa chooses no effort per session |
| `control.tools` | unsupported | nothing holds a session to an exact set of tools |
| `control.launch.modes` | `ask` only | the mode of a session is not a parameter the bridge takes |
| `reading`, `insert` | unsupported | the bridge keeps its own journal and serves no read of it |

`tools: "all"` is the only tool mode that is accepted: `niwa-only` and `{ allow: [...] }` are
refused with `Unsupported` before a session is started.

The only working mode is **`ask`**. `auto` and `full` are refused by name, before a session is
started. Niwa sets `DSH_PERMISSION_MODE=workspace-write`, which selects DeepSeek’s `ask` approval
policy. DeepSeek sends one-time approval requests through ACP to the Niwa owner.

## The profile of a session

A session of this kind needs, inside a box:

- the program `dsh`, and the Node runtime it runs on (its profile `use`s the catalog's `node`);
- the package it was installed in;
- its own home, to write: the profiles it boots, the sessions it persists, its cache and the
  credentials file beside them;
- the standard DeepSeek API and account endpoints: `api.deepseek.com`, `harness.deepseek.com`, and `platform.deepseek.com`.

Use a dedicated DSH home. To configure another provider endpoint, set `net` to add a host or
`boxProfile.net` to replace the list.

```ts
harnesses.register(
  deepseek({
    id: "deepseek-review",
    boxProfile: { net: ["llm.example.com"] },
  }),
);
```

The profile is **`admitted`**. The live suite includes a dedicated nono check.

For a hoisted npm installation, install `@deepseek-ai/dsh` as the sole direct dependency in a
dedicated prefix. The profile can then allow reads of that prefix’s `node_modules` for runtime
dependencies. Global installations with dependencies nested under the DSH package use the package
directory.

## Requirements and credentials

- **Node.** The CLI of the harness is a Node program and asks for `node >= 24.9.0`. The profile
  grants the runtime it finds; a build that needs a newer one must be run with it.
- **Credentials.** The bridge needs the credentials of the provider of the session. The local
  credential store of the harness keeps them in `$DSH_HOME/.credentials.yaml`, layered over the
  environment (`DEEPSEEK_API_KEY`), the `.env` of the project and the `.env` of the harness home.
  Use the managed credentials file in the selected DSH home for boxed sessions.
- **The model.** The model of a session is the exact value the ACP advertises, never an alias:
  the bridge offers opaque values of the form `["<provider>", "<model>"]` and refuses anything it
  did not advertise. The shipped `acp` profile starts with `deepseek-v4-flash`; the value the
  session really runs is read back from the config options of the session.

## The ACP surface it speaks

| Call | What it does |
|---|---|
| `initialize` | the handshake; answers with `protocolVersion: 1` and the session capabilities `close`, `list` and `resume` |
| `session/new` | a fresh persistent agent; answers with its id and its complete configuration-option state |
| `session/resume` | a persisted inactive session; its log is restored **without replaying** the transcript |
| `session/prompt` | one prompt at a time per session; the answer of the request is the end of the turn |
| `session/cancel` | a **notification**, the prompt-owned cancellation path |
| `session/close` | quiescent cancellation, update draining, persistence flush and disposal |
| `session/set_config_option` | the model, among others; answers with the complete resulting state |
| `session/list` | the metadata of the persisted sessions, newest first — not the transcript |
| `session/update` | committed messages and thoughts, generic tool lifecycle, configuration and context usage |
| `session/request_permission` | a permission prompt with one-shot allow/reject choices |

`session/list` returns metadata, and `session/resume` raises a session without replaying its
transcript: the reading of the history is not served, and Niwa keeps the binding of the native id
itself.

## Live verification

Supply the executable and either `DEEPSEEK_API_KEY` or a managed credentials file selected via
`NIWA_DEEPSEEK_CREDENTIALS`. The test copies the selected credentials into temporary DSH homes.
Set `NIWA_DEEPSEEK_MODEL` to choose an exact advertised ACP model value.

```sh
NIWA_LIVE=1 DSH_BIN=/absolute/path/to/dsh bun test packages/niwa/test/deepseek-live.test.ts
```

The first test runs the Niwa CLI and checks a real answer, cancellation, and recovery of the model’s
context after a cold resume. The nono test checks the box manifest and a separate real answer.
