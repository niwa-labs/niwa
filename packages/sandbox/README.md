# @niwa-labs/sandbox

Process boxes (srt and nono), `BoxSpec`, launching a process inside a box, and how a box gets its access.

A box profile may request Unix socket bind with
`unixSocketBind: ["sessionTemp", { dir: "/absolute/socket-dir" }]`.
`sessionTemp` names the launch's private `TMPDIR`. Explicit directories can
also use `~/`. Each must exist at launch and have a separate filesystem write
grant. macOS nono grants bind and connect for socket files directly in those
directories. The exact-path connect list (`sockets`) and TCP listeners
(`listen`) are separate. srt and Niwa's Linux nono adapter refuse scoped Unix
socket bind requests.

- A **profile** is the access a program needs: `{ use?, read?, write?, net?, probes?, listen?, unixSocketBind? }`, or a
  function of `{ home, env, bin }` (`bin(name)` gives the program's path, its real path and its package root).
  `@niwa-labs/sandbox/profiles` is the catalog, in three kinds of leaf and some composites:
  tools (`git`, `node`, `npm`, `pnpm`, `yarn`, `bun`, `deno`, `cargo`, `python`, `uv`, `go`: programs, configuration
  and caches, no network, no credentials); sensitive leaves (`git-auth`, `npm-auth`, `cargo-auth`, `pypi-auth`, `gh`,
  `docker`); hosts only (`net-npm`, `net-jsr`, `net-pypi`, `net-crates`, `net-go`, `net-node`, `net-github`); and
  composites that only `use` (`js`, `rust`, `py`, `golang`, `build` offline, `net-registries`, `install` =
  build + registries + GitHub). Paths follow the tool's own environment variables, then XDG, then the macOS default.
- A profile with **`sensitive: true`** holds secrets or a way out of the box. It is never taken through another
  profile (the ask is refused naming the chain, `profile:dev › gh is sensitive`): each is asked for by its own name and
  its exact rule `box.use@<name>`, which no wildcard of a grant covers. Harness and MCP profiles may not use one, nor
  `"project"` or `"toolchains"`; an MCP profile (`McpServerSpec.box`) holds only the keys of a profile. The toolchains
  never open a sensitive leaf's places (its program is read like any). A longest-path rule keeps a file a sensitive
  profile names closed to a box that took a profile naming its directory.
- **`config`** on a profile is token-bearing configuration (a package manager's rc, `~/.bunfig.toml`, cargo's
  `config.toml`, `pip.conf`): the boxes that take the tool read it, the toolchains never open it. What a host
  override of a built-in reads beyond the built-in is not opened by the toolchains either.
- **Cache poisoning.** `build` and `install` (and the tools in them) write caches and stores whose contents later
  run as code: corepack, the pnpm store, cargo's registry sources, uv's Pythons, the Go build cache. A box that
  takes them can poison what the host and other boxes execute. They are not in the shipped defaults (sessions
  `["project","toolchains","git"]`, proc `["toolchains","git"]`): ask for them, or let a host choose them.
- A harness or MCP profile is also checked against the sensitive profiles: naming a place one names (or its
  ancestor) is refused with both named. So is a program given by its path (`bin("/home/u/.npmrc")`) in any profile.
- **`closedEnv`** on a leaf is the environment of the boxes that do not take it, steering a tool off the closed file
  (a closed file fails with EPERM, which tools take as fatal): `npm-auth` sets `NPM_CONFIG_USERCONFIG=/dev/null`, `git`
  sets `GIT_CONFIG_GLOBAL=/dev/null`. A value the launch sets itself wins.
- **Host profiles**: a name is `[a-z0-9][a-z0-9-]*`. `project`, `toolchains`, `harness-*` and `mcp-*` are reserved, a
  profile named `*-auth` must be sensitive, and `net-*` holds hosts only. A host profile named like a built-in
  overrides it: a function `(context, base) => profile` gets the built-in's result (spread it to extend, ignore it to
  replace; it cannot clear `sensitive`). A host profile with a reserved name, or naming a place a sensitive profile
  names, is left out (the host still starts): `host.warnings()` lists it and every plan's `skipped` says so;
  `host.sources()` says whether a profile is `built-in`, `host` or `host-override`.
- `ctx.bin(name)` also reaches what the shim of a version manager reads: proto's tools (by their own names, npm and
  pnpm apart from node), plugins, `bin`, `shims` and `~/.prototools`; asdf's plugin; mise's configuration; pyenv's
  libexec and plugins; and the home of rustup for `cargo`/`rustc`. A proto shim also needs proto's `temp` and
  `cache` and wasmtime's cache written, which the toolchains grant (the one write they give, a poisoning risk of
  its own). Nothing grants a store for writing. Checked under `nono` on macOS: a proto shim still fails there
  (its WebAssembly plugin load is refused with EPERM), while the real binary it points to runs; put the real
  directory first on PATH, or override the tool's profile as an owner's host does.
- The plan records `closure` (the profiles each requested name resolved to), kept in the manifest, so an audit shows
  what a grant by name gave when a host redefines a profile.
- Profiles **compose** through `use`: it names other profiles (the catalog's, the host's, `"project"`,
  `"toolchains"`), and taking a profile takes its closure. A role is a profile that only uses (`{ use: ["project",
  "git", "npm"] }`); a runtime is used rather than listed (`npm` is `{ use: ["node"], ... }`). The planner expands
  `use` recursively, refuses a cycle (`profile cycle: a › b › a`) and an unknown name (`profile:a uses b, which is no
  profile`), and records each path with its chain of origin (`profile:dev › build › runtime`), as the manifest,
  `explain` and denial hints show it. A grant rule is asked once, for the name the box asked for
  (`box.use@dev`), not per profile of the closure; a default that names a role makes its closure free to ask for.
  What a profile writes stays closed to boxes that take none of the profiles that use it: closure is per leaf.
- A harness installation's profile and an MCP server's `box` are profiles too: inline or, for an MCP server, by name.
  The server's profile (`McpServerSpec.box`, recorded as `mcp:<name>`) is taken like a profile of the launch: no rule
  of a grant, and no other profile may close its paths.
- `sandbox({ adapter?, profiles?, closed? })` is a host's sandbox: the catalog, the host's own
  profiles (their names typed by augmenting `BoxProfiles`), and the profile of every harness
  installation, given by the sessions module.
- A box asks with `{ allow: [...] }` (added to the host's default) or `{ only: [...] }` (replacing it):
  `"project"` (the working directory, writable), `"toolchains"` (the PATH, Homebrew and the catalog's
  programs, readable), a profile's name, `{ read }`, `{ write }`, `{ net }`.
- `net` lists outbound hosts. A profile's `listen` declares one required inbound TCP listener
  reachable from the host, for example `listen: { host: "127.0.0.1", port: 8080 }`. It accepts
  `127.0.0.1` or `::1` and one port from 1 through 65535. Port `0` means the OS assigns one ephemeral
  port at bind time. A box grants no host-reachable inbound TCP listener unless its profile asks
  for one. `PlanInput.network: false` refuses a required listener and disables outbound access.
  The backend must enforce the requested address and port selection. Stock srt and nono refuse a
  spec requesting a listener before starting the agent.
- The plan guarantees the paths it allows and the paths it closes: every path a profile names is closed
  to every box that did not take it (programs excepted), and so are `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/Library/Keychains` and niwa's own secrets, unless a place in them is asked for by name. The rest is
  the sandbox's own: srt reads it, nono does not. A sandbox that cannot hold the plan refuses it with
  `BoxRefused`, every reason at once.
- Widening beyond the host's default needs a rule of the caller's grant: `box.use@<profile>`,
  `box.read@<path>`, `box.write@<path>`, `box.net@<host>`.
- `BoxManifest` records the request and its origins, resolved paths, outbound hosts, the TCP
  listener and Unix socket bind grants with their profile origins, what was closed and left out,
  the rules taken, and the policy the sandbox applies.

## External Git worktrees

A linked checkout has a checkout-specific Git directory (holding its HEAD and index) and a
common Git directory (holding its objects, refs and config). From a trusted shell, find both paths
for the intended checkout before granting access:

```sh
git -C "$checkout" rev-parse --path-format=absolute --git-dir --git-common-dir
```

For example, if the command prints `/home/dev/repo/.git/worktrees/review` and
`/home/dev/repo/.git`, one read entry for the latter covers both. If the directories are
separate, include a read entry for each canonical directory. An external MCP client can start
`session.start` with `harness: "codex-luna"`, the linked checkout as `cwd`, and this box:

```json
{"only":["toolchains",{"write":"/home/dev/review"},{"read":"/home/dev/repo/.git"}]}
```

The caller needs `box.read@/home/dev/repo/.git` when the host default does not already provide
that read access. The checkout write and toolchains also need authorization when outside the
default. With the normal session default, `{"allow":[{"read":"/home/dev/repo/.git"}]}` adds
the same metadata access. Use a checkout `read` entry if the session only reads source.

`git log` needs read access to the Git metadata. A Go build can put its cache and output in the
session's writable `TMPDIR` using `GOCACHE="$TMPDIR/go-cache" go build -o "$TMPDIR/app" .`.
If the Go installation is outside the readable toolchain paths, grant read access to its
installation directory too. Git operations that update the index, refs or objects need separate
write authorization for the metadata they change.

The external checkout pointers validate coverage of the requested paths. Only a verified host
registration supplies additional Git paths automatically. If a cwd is inside another harness's
closed home, choose a cwd outside that home or start the harness that owns it.
