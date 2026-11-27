/**
 * The catalog: profiles of the common tools, as data.
 *
 * Every tool has up to three leaves. `<tool>` holds its programs, its configuration (read) and its
 * caches (write), and no network and no credentials. `<tool>-auth` holds the credential files, and
 * is sensitive. `net-<registry>` holds hosts only, named by registry, as several tools share one.
 * Composites (`js`, `build`, `install`, ...) only `use` leaves; none holds a sensitive one.
 *
 * `config` names what may hold a token and is not a credential file proper (a package manager's rc,
 * `config.toml`, `pip.conf`): only a box that takes the tool reads it, the toolchains do not open it.
 *
 * `build` and `install` write caches and stores whose contents later run as code (corepack, the pnpm
 * store, cargo's registry sources, uv's Pythons, the Go build cache): a box that takes them can
 * poison what the host and other boxes run. They are not in the shipped defaults; ask for them, or
 * let a host choose them.
 *
 * A box that takes a profile gets its places; a box that does not finds them closed, but for what
 * the profile reads (its program, its configuration) when the box takes the toolchains: a tool
 * runs there, and what it writes stays closed. A host or a plugin adds the tools it needs with
 * `sandbox({ profiles })`, and a host profile named like a built-in overrides it.
 *
 * Every path is resolved as the tool resolves it: its own environment variable, then the XDG one,
 * then the macOS default; both the legacy and the XDG places are named when the tool reads both. A
 * path is named even when it is absent. No tool is run to ask it.
 */

import type { BoxProfile } from "./profile.ts";

export type { BoxProfile, HostProfile, ProfileContext, ProfilePaths } from "./profile.ts";

type Env = Readonly<Record<string, string | undefined>>;

const xdgConfig = (home: string, env: Env) => env["XDG_CONFIG_HOME"] ?? `${home}/.config`;
const xdgCache = (home: string, env: Env) => env["XDG_CACHE_HOME"] ?? `${home}/.cache`;
const xdgData = (home: string, env: Env) => env["XDG_DATA_HOME"] ?? `${home}/.local/share`;
const cargoHomeOf = (home: string, env: Env) => env["CARGO_HOME"] ?? `${home}/.cargo`;
const npmrcOf = (home: string, env: Env) => env["NPM_CONFIG_USERCONFIG"] ?? env["npm_config_userconfig"] ?? `${home}/.npmrc`;

/**
 * git: the programs and the user's configuration, its ignores and attributes. Not the credentials
 * its store keeps (`git-auth`). Boxes without it are pointed at no global configuration.
 */
export const git: BoxProfile = ({ home, env, bin }) => {
  const config = `${xdgConfig(home, env)}/git`;
  return {
    read: [...bin("git"), ...bin("git-lfs"), `${home}/.gitconfig`, `${config}/config`, `${config}/ignore`, `${config}/attributes`],
    closedEnv: { GIT_CONFIG_GLOBAL: "/dev/null" },
  };
};

/** node: the runtime and its corepack, with corepack's downloads. */
export const node: BoxProfile = ({ home, env, bin }) => ({
  read: [...bin("node"), ...bin("npx"), ...bin("corepack")],
  write: [env["COREPACK_HOME"] ?? `${xdgCache(home, env)}/node/corepack`],
});

/** npm: the program, its cache and node-gyp's. The user's `.npmrc` is `npm-auth`'s. */
export const npm: BoxProfile = ({ home, env, bin }) => ({
  use: ["node"],
  read: bin("npm"),
  write: [
    env["npm_config_cache"] ?? env["NPM_CONFIG_CACHE"] ?? `${home}/.npm`,
    `${xdgCache(home, env)}/node-gyp`,
    `${home}/Library/Caches/node-gyp`,
  ],
});

/** pnpm: the program, its configuration, its content store, its cache and its state. */
export const pnpm: BoxProfile = ({ home, env, bin }) => {
  const pnpmHome = env["PNPM_HOME"] ?? `${home}/Library/pnpm`;
  return {
    use: ["node"],
    read: [...bin("pnpm"), ...bin("pnpx")],
    config: [`${home}/Library/Preferences/pnpm`, `${xdgConfig(home, env)}/pnpm`],
    write: [
      ...(env["npm_config_store_dir"] ? [env["npm_config_store_dir"]] : [`${pnpmHome}/store`, `${xdgData(home, env)}/pnpm/store`]),
      `${home}/Library/Caches/pnpm`,
      `${xdgCache(home, env)}/pnpm`,
      `${env["XDG_STATE_HOME"] ?? `${home}/.local/state`}/pnpm`,
    ],
  };
};

/** yarn: the program, its legacy configuration and its caches. `.yarnrc.yml` is `npm-auth`'s. */
export const yarn: BoxProfile = ({ home, env, bin }) => ({
  use: ["node"],
  read: bin("yarn"),
  config: [`${home}/.yarnrc`],
  write: [
    env["YARN_CACHE_FOLDER"] ?? `${home}/Library/Caches/Yarn`,
    env["YARN_GLOBAL_FOLDER"] ?? `${home}/.yarn/berry`,
    `${xdgCache(home, env)}/yarn`,
  ],
});

/** bun: the runtime, its configuration and its install cache. */
export const bun: BoxProfile = ({ home, env, bin }) => ({
  read: [...bin("bun"), ...bin("bunx")],
  config: [`${home}/.bunfig.toml`],
  write: [env["BUN_INSTALL_CACHE_DIR"] ?? `${env["BUN_INSTALL"] ?? `${home}/.bun`}/install/cache`],
});

/** deno: the runtime and its cache directory. */
export const deno: BoxProfile = ({ home, env, bin }) => ({
  read: bin("deno"),
  write: [env["DENO_DIR"] ?? `${home}/Library/Caches/deno`, `${xdgCache(home, env)}/deno`],
});

/**
 * cargo: the programs, the toolchains rustup installed, the configuration, and the registry and git
 * caches with the lock files of the home's root. The registry token is `cargo-auth`'s.
 */
export const cargo: BoxProfile = ({ home, env, bin }) => {
  const cargoHome = cargoHomeOf(home, env);
  return {
    read: [
      ...bin("cargo"), ...bin("rustc"), ...bin("rustfmt"), ...bin("cargo-clippy"), ...bin("clippy-driver"),
      env["RUSTUP_HOME"] ?? `${home}/.rustup`,
    ],
    config: [`${cargoHome}/config.toml`, `${cargoHome}/config`],
    write: [`${cargoHome}/registry`, `${cargoHome}/git`, `${cargoHome}/.package-cache`, `${cargoHome}/.package-cache-mutate`, `${cargoHome}/.global-cache`],
  };
};

/** python: the interpreter and pip, pip's configuration and its cache. */
export const python: BoxProfile = ({ home, env, bin }) => ({
  read: [
    ...bin("python3"), ...bin("python"), ...bin("pip3"), ...bin("pip"),
  ],
  config: [
    `${xdgConfig(home, env)}/pip`, `${home}/Library/Application Support/pip`, `${home}/.pip`,
    ...(env["PIP_CONFIG_FILE"] ? [env["PIP_CONFIG_FILE"]] : []),
  ],
  write: [env["PIP_CACHE_DIR"] ?? `${home}/Library/Caches/pip`, `${xdgCache(home, env)}/pip`],
});

/** uv: the programs, its configuration, the Pythons it installs and its cache. */
export const uv: BoxProfile = ({ home, env, bin }) => ({
  read: [...bin("uv"), ...bin("uvx")],
  config: [`${xdgConfig(home, env)}/uv`],
  write: [env["UV_CACHE_DIR"] ?? `${xdgCache(home, env)}/uv`, env["UV_PYTHON_INSTALL_DIR"] ?? `${xdgData(home, env)}/uv`],
});

/** go: the programs, its environment file, the module cache and the build cache. */
export const go: BoxProfile = ({ home, env, bin }) => {
  const gopath = env["GOPATH"]?.split(":").filter(Boolean)[0] ?? `${home}/go`;
  return {
    read: [...bin("go"), ...bin("gofmt"), ...(env["GOENV"] ? [env["GOENV"]] : [`${home}/Library/Application Support/go/env`, `${xdgConfig(home, env)}/go/env`])],
    write: [
      env["GOMODCACHE"] ?? `${gopath}/pkg/mod`,
      ...(env["GOCACHE"] ? [env["GOCACHE"]] : [`${home}/Library/Caches/go-build`, `${xdgCache(home, env)}/go-build`]),
    ],
  };
};

// --- The sensitive leaves: shipped, never part of a default or a composite.

/** git-auth: the credentials git's store writes. */
export const gitAuth: BoxProfile = ({ home, env }) => ({
  sensitive: true,
  write: [`${home}/.git-credentials`, `${xdgConfig(home, env)}/git/credentials`],
});

/**
 * npm-auth: the user's `.npmrc` and `.yarnrc.yml`, which hold registry tokens. npm, pnpm, yarn and
 * bun all read the first. Boxes without it are pointed at an empty user configuration.
 */
export const npmAuth: BoxProfile = ({ home, env }) => ({
  sensitive: true,
  read: [npmrcOf(home, env), `${home}/.yarnrc.yml`],
  closedEnv: { NPM_CONFIG_USERCONFIG: "/dev/null" },
});

/** cargo-auth: the registry token cargo keeps in its home. */
export const cargoAuth: BoxProfile = ({ home, env }) => ({
  sensitive: true,
  read: [`${cargoHomeOf(home, env)}/credentials.toml`, `${cargoHomeOf(home, env)}/credentials`],
});

/** pypi-auth: the index credentials of `.pypirc`. */
export const pypiAuth: BoxProfile = ({ home }) => ({ sensitive: true, read: [`${home}/.pypirc`] });

/** gh: the program, its configuration (written by `gh auth login`, holds the tokens) and GitHub's API hosts. */
export const gh: BoxProfile = ({ home, env, bin }) => ({
  sensitive: true,
  read: bin("gh"),
  write: [env["GH_CONFIG_DIR"] ?? `${xdgConfig(home, env)}/gh`],
  net: ["api.github.com", "github.com", "uploads.github.com"],
});

/** docker: the program, its configuration and its socket, which is a way out of the box altogether. */
export const docker: BoxProfile = ({ home, env, bin }) => {
  const host = env["DOCKER_HOST"];
  const sockets = host?.startsWith("unix://") ? [host.slice("unix://".length)] : ["/var/run/docker.sock", `${home}/.docker/run/docker.sock`];
  return {
    sensitive: true,
    read: [...bin("docker"), `${env["DOCKER_CONFIG"] ?? `${home}/.docker`}/config.json`],
    write: sockets,
  };
};

// --- The net leaves: hosts only.

const hosts = (...names: string[]): BoxProfile => ({ net: names });

export const netNpm = hosts("registry.npmjs.org");
export const netJsr = hosts("jsr.io", "npm.jsr.io");
export const netPypi = hosts("pypi.org", "files.pythonhosted.org");
export const netCrates = hosts("crates.io", "index.crates.io", "static.crates.io");
export const netGo = hosts("proxy.golang.org", "sum.golang.org");
export const netNode = hosts("nodejs.org");
export const netGithub = hosts("github.com", "codeload.github.com", "raw.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com");

// --- The composites: they only use.

/** js: every JavaScript runtime and package manager, offline. */
export const js: BoxProfile = { use: ["node", "npm", "pnpm", "yarn", "bun", "deno"] };
export const rust: BoxProfile = { use: ["cargo"] };
export const py: BoxProfile = { use: ["python", "uv"] };
export const golang: BoxProfile = { use: ["go"] };
/** build: the tools of every language, with their configuration and caches, and no network. */
export const build: BoxProfile = { use: ["js", "rust", "py", "golang"] };
export const netRegistries: BoxProfile = { use: ["net-npm", "net-jsr", "net-pypi", "net-crates", "net-go", "net-node"] };
/** install: `build`, and the registries and GitHub it fetches dependencies from. */
export const install: BoxProfile = { use: ["build", "net-registries", "net-github"] };

/** Every profile of the catalog, by its name. */
export const catalog = {
  git, node, npm, pnpm, yarn, bun, deno, cargo, python, uv, go,
  "git-auth": gitAuth, "npm-auth": npmAuth, "cargo-auth": cargoAuth, "pypi-auth": pypiAuth, gh, docker,
  "net-npm": netNpm, "net-jsr": netJsr, "net-pypi": netPypi, "net-crates": netCrates, "net-go": netGo, "net-node": netNode, "net-github": netGithub,
  js, rust, py, golang, build, "net-registries": netRegistries, install,
} as const satisfies Readonly<Record<string, BoxProfile>>;
