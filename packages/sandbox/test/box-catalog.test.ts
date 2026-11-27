// The base catalog and the guards around profiles that compose.
//
// What it proves:
//   1. sensitive leaves are never taken through another profile (the whole ask is refused, chain named), need their own
//      exact rule, and are not opened by toolchains; a host override cannot clear the flag
//   2. harness and MCP profiles may use neither built-in items nor sensitive profiles, and an MCP profile holds
//      only the keys of a profile
//   3. a host profile with a reserved name or over a sensitive path is left out, and the host still starts
//   4. an override gets the built-in as base; sources say where each profile comes from
//   5. the catalog's leaves follow their environment variables; composites hold no sensitive leaf
//   6. closedEnv points a box without the leaf away from its closed file; the closed list is extended
//   7. a plan records the closure each name resolved to; an `only` box ignores a broken default it does not take
//   8. version-manager shims reach the manager's store; an installation's keychain services merge across its closure

import { afterAll, beforeAll, expect, test } from "bun:test";

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { ALWAYS_CLOSED, admit, boxManifest, lintProfiles, nono, programPaths, resolveProfile, sandbox } from "@niwa-labs/sandbox";
import type { BoxProfile } from "@niwa-labs/sandbox";
import { catalog } from "@niwa-labs/sandbox/profiles";

let root = "";
let savedPath: string | undefined;
const at = (...parts: string[]) => join(root, ...parts);
const base = () => ({ cwd: at("work"), defaults: { allow: [] }, network: true }) as const;
const resolve = (name: keyof typeof catalog, env: Record<string, string | undefined> = {}, home = "/home/u") =>
  resolveProfile(catalog[name], name, { home, env: { PATH: at("bin"), ...env } });

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "niwa-catalog-")));
  savedPath = process.env["PATH"];
  mkdirSync(at("bin"));
  mkdirSync(at("work"));
  for (const name of ["python3", "pip3", "pnpm", "gh", "go", "npm", "node", "git"]) {
    writeFileSync(at("bin", name), "#!/bin/sh\n");
    chmodSync(at("bin", name), 0o755);
  }
  process.env["PATH"] = at("bin");
});

afterAll(() => {
  process.env["PATH"] = savedPath;
  rmSync(root, { recursive: true, force: true });
});

test("a sensitive profile reached through another refuses the whole ask, naming the chain", () => {
  const made = sandbox({ profiles: { dev: { use: ["npm", "gh"] }, deep: { use: ["dev"] } } });
  const plan = made.plan({ ...base(), request: { allow: ["dev"] } });
  expect(plan.refusals.map((one) => one.code)).toEqual(["sensitive"]);
  expect(plan.refusals[0]?.message).toContain("profile:dev › gh is sensitive");
  expect(plan.refusals[0]?.message).toContain("box.use@gh");
  expect(made.plan({ ...base(), request: { allow: ["deep"] } }).refusals[0]?.message).toContain("profile:deep › dev › gh is sensitive");
});

test("a sensitive profile asked by its own name takes an exact rule, and no wildcard of a grant covers it", () => {
  const made = sandbox();
  const plan = made.plan({ ...base(), request: { allow: ["gh", "npm"] } });
  expect(plan.refusals).toEqual([]);
  expect(plan.rules).toEqual(["box.use@gh", "box.use@npm"]);
  expect(plan.exact).toEqual(["box.use@gh"]);
  expect(plan.net.map((one) => one.host)).toContain("api.github.com");
  const covering = (rule: string) => (rule === "box.use@gh" ? "box.use@*" : rule);
  expect(() => admit(plan, nono(), covering)).toThrow(/only that exact rule grants it/);
  expect(() => admit(plan, nono(), (rule) => rule)).not.toThrow(/exact/);
});

test("a host default may name a sensitive leaf only by its name, and then asking for it is free", () => {
  const made = sandbox();
  const plan = made.plan({ ...base(), defaults: { allow: ["gh"] }, request: { allow: ["gh"] } });
  expect(plan.rules).toEqual([]);
  const through = sandbox({ profiles: { dev: { use: ["gh"] } } }).plan({ ...base(), defaults: { allow: ["dev"] } });
  expect(through.refusals.map((one) => one.code)).toEqual(["sensitive"]);
});

test("toolchains open what the tools read, never what a sensitive leaf names, but its program", () => {
  const plan = sandbox().plan({ ...base(), request: { allow: ["toolchains"] } });
  expect(plan.paths.some((need) => need.path.endsWith("/.npmrc"))).toBe(false);
  expect(plan.closed).toContainEqual({ path: join(realpathSync(homedir()), ".npmrc"), from: "profile:npm-auth" });
  expect(plan.paths.some((need) => need.path === at("bin", "gh"))).toBe(true);
  expect(plan.closed.some((one) => one.path === at("bin", "gh"))).toBe(false);
});

test("an override gets the built-in as base, and cannot clear sensitive; sources say what comes from where", () => {
  const made = sandbox({
    profiles: {
      git: (_context, base) => ({ ...base, read: [...(base.read ?? []), at("extra.gitconfig")] }),
      gh: () => ({ write: [at("gh-config")], sensitive: false }),
      "net-npm": { net: ["npm.corp.example"] },
      corp: { net: ["corp.example"] },
    },
  });
  expect(made.sources().get("git")).toBe("host-override");
  expect(made.sources().get("net-npm")).toBe("host-override");
  expect(made.sources().get("gh")).toBe("host-override");
  expect(made.sources().get("corp")).toBe("host");
  expect(made.sources().get("npm")).toBe("built-in");
  const plan = made.plan({ ...base(), request: { allow: ["git", "gh", "net-npm"] } });
  expect(plan.paths.some((need) => need.path === at("extra.gitconfig"))).toBe(true);
  expect(plan.paths.some((need) => need.path.endsWith(".gitconfig"))).toBe(true);
  expect(plan.net.map((one) => one.host)).toEqual(["npm.corp.example"]);
  expect(plan.exact).toEqual(["box.use@gh"]);
  expect(plan.rules).toContain("box.use@gh");
});

test("harness and MCP profiles may use neither built-in items nor sensitive profiles", () => {
  const made = sandbox();
  made.install("agent", { use: ["node", "gh"], write: [at("agent-home")] });
  const plan = made.plan({ ...base(), owner: "agent" });
  expect(plan.refusals[0]).toMatchObject({ code: "sensitive" });
  expect(plan.refusals[0]?.message).toContain("harness:agent › gh is sensitive: a harness or MCP profile cannot use it");
  made.install("builtin", { use: ["project"] });
  expect(made.plan({ ...base(), owner: "builtin" }).refusals[0]?.message).toContain("harness:builtin uses project");
  const named = made.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: "npm-auth" }] });
  expect(named.refusals[0]?.message).toContain("mcp:srv › npm-auth is sensitive");
  const toolchains = made.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { use: ["toolchains"] } }] });
  expect(toolchains.refusals[0]?.message).toContain("mcp:srv uses toolchains");
  expect(made.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: "npm" }] }).refusals).toEqual([]);
});

test("an MCP profile with a key a profile does not have is refused, naming it", () => {
  const made = sandbox();
  expect(() => made.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { programs: ["srv"] } as BoxProfile }] })).toThrow(/unknown key "programs"/);
});

test("a host profile over a place a sensitive profile names is left out; the host starts", () => {
  const made = sandbox({ profiles: { wide: { read: [join(homedir(), ".config", "gh")] }, fine: { read: [at("x")] } } });
  expect(made.names()).not.toContain("wide");
  expect(made.names()).toContain("fine");
  expect(made.warnings()[0]).toContain("wide is left out: it names");
  expect(made.warnings()[0]).toContain("sensitive profile gh");
  expect(made.plan({ ...base() }).skipped[0]?.why).toContain("wide");
  // The built-in catalog passes its own lint.
  expect(lintProfiles(new Map(Object.entries(catalog)))).toEqual([]);
});

test("-auth names a sensitive profile and net- names hosts only", () => {
  const made = sandbox({ profiles: { "x-auth": { read: [at("x")] }, "net-x": { read: [at("y")], net: ["x.example"] } } });
  expect(made.plan({ ...base(), request: { allow: ["x-auth" as "npm"] } }).refusals[0]?.message).toContain("must be sensitive");
  expect(made.plan({ ...base(), request: { allow: ["net-x" as "npm"] } }).refusals[0]?.message).toContain("names hosts only");
  expect(() => sandbox({ profiles: { "Bad_Name": {} } })).toThrow(/profile name/);
});

test("the tools follow their environment variables, with defaults under the home", () => {
  expect(resolve("pnpm", { PNPM_HOME: "/opt/pnpm", npm_config_store_dir: "/store" }).write).toEqual(expect.arrayContaining(["/store"]));
  expect(resolve("pnpm").write).toEqual(expect.arrayContaining(["/home/u/Library/pnpm/store", "/home/u/.local/share/pnpm/store"]));
  expect(resolve("pnpm").use).toEqual(["node"]);
  expect(resolve("python", { PIP_CACHE_DIR: "/c/pip" }).write).toContain("/c/pip");
  expect(resolve("python").read).toContain(at("bin", "python3"));
  expect(resolve("python").config).toEqual(["/home/u/.config/pip", "/home/u/Library/Application Support/pip", "/home/u/.pip"]);
  expect(resolve("pnpm").config).toEqual(["/home/u/Library/Preferences/pnpm", "/home/u/.config/pnpm"]);
  expect(resolve("uv").config).toEqual(["/home/u/.config/uv"]);
  expect(resolve("yarn").config).toEqual(["/home/u/.yarnrc"]);
  expect(resolve("bun").config).toEqual(["/home/u/.bunfig.toml"]);
  expect(resolve("cargo", { CARGO_HOME: "/cg" }).config).toEqual(["/cg/config.toml", "/cg/config"]);
  expect(resolve("go", { GOMODCACHE: "/m", GOCACHE: "/c", GOENV: "/e" })).toMatchObject({ write: ["/m", "/c"], read: expect.arrayContaining(["/e"]) });
  expect(resolve("go", { GOPATH: "/a:/b" }).write).toContain("/a/pkg/mod");
  expect(resolve("deno", { DENO_DIR: "/d" }).write).toContain("/d");
  expect(resolve("yarn", { YARN_CACHE_FOLDER: "/y" }).write).toContain("/y");
  expect(resolve("cargo", { CARGO_HOME: "/cg" }).write).toEqual(expect.arrayContaining(["/cg/registry", "/cg/git", "/cg/.package-cache", "/cg/.global-cache"]));
  expect(resolve("cargo-auth", { CARGO_HOME: "/cg" }).read).toEqual(["/cg/credentials.toml", "/cg/credentials"]);
  expect(resolve("npm-auth", { NPM_CONFIG_USERCONFIG: "/me/npmrc" }).read).toEqual(["/me/npmrc", "/home/u/.yarnrc.yml"]);
  expect(resolve("npm").write).toEqual(expect.arrayContaining(["/home/u/.npm"]));
  expect(resolve("npm").write).not.toContain("/home/u/.npmrc");
  expect(resolve("git").write).toEqual([]);
  expect(resolve("git-auth").write).toEqual(["/home/u/.git-credentials", "/home/u/.config/git/credentials"]);
  expect(resolve("gh", { GH_CONFIG_DIR: "/g" }).write).toEqual(["/g"]);
  expect(resolve("docker", { DOCKER_HOST: "unix:///run/d.sock" }).write).toEqual(["/run/d.sock"]);
  expect(resolve("docker").write).toContain("/var/run/docker.sock");
  for (const name of ["git-auth", "npm-auth", "cargo-auth", "pypi-auth", "gh", "docker"] as const) expect(resolve(name).sensitive).toBe(true);
  expect(resolve("net-github").net).toContain("codeload.github.com");
});

test("the composites hold no sensitive leaf, and install takes build and the registries", () => {
  const reach = (name: string, seen = new Set<string>()): Set<string> => {
    for (const used of resolve(name as keyof typeof catalog).use) if (!seen.has(used)) { seen.add(used); reach(used, seen); }
    return seen;
  };
  for (const composite of ["js", "rust", "py", "golang", "build", "net-registries", "install"]) {
    for (const leaf of reach(composite)) expect(resolve(leaf as keyof typeof catalog).sensitive, `${composite} › ${leaf}`).toBe(false);
  }
  expect([...reach("install")]).toEqual(expect.arrayContaining(["build", "js", "npm", "cargo", "uv", "net-registries", "net-npm", "net-github"]));
  const plan = sandbox().plan({ ...base(), request: { allow: ["install"] } });
  expect(plan.refusals).toEqual([]);
  expect(plan.rules).toEqual(["box.use@install"]);
  expect(plan.net.map((one) => one.host)).toEqual(expect.arrayContaining(["registry.npmjs.org", "pypi.org", "github.com"]));
  expect(plan.paths.some((need) => need.from === "profile:install › build › js › npm" && need.mode === "write")).toBe(true);
  expect(plan.closure).toEqual([{ name: "install", profiles: expect.arrayContaining(["install", "build", "js", "npm", "node", "net-github"]) }]);
});

test("a box without the leaf is pointed away from its closed file, and a launch's own value wins", () => {
  const without = sandbox().plan({ ...base() });
  expect(without.closedEnv).toContainEqual({ name: "NPM_CONFIG_USERCONFIG", value: "/dev/null", from: "profile:npm-auth" });
  expect(without.closedEnv).toContainEqual({ name: "GIT_CONFIG_GLOBAL", value: "/dev/null", from: "profile:git" });
  const taking = sandbox().plan({ ...base(), request: { allow: ["npm-auth", "git"] } });
  expect(taking.closedEnv ?? []).toEqual([]);
  const admitted = admit(without, nono(), (rule) => rule, { env: { NPM_CONFIG_USERCONFIG: "/mine" } });
  expect(admitted.spec.env["NPM_CONFIG_USERCONFIG"]).toBe("/mine");
  expect(admitted.spec.env["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
  expect(boxManifest(without, [], admitted.manifest).env).toContain("GIT_CONFIG_GLOBAL");
});

test("the closed list holds the secrets of the home", () => {
  for (const path of ["~/.netrc", "~/.gnupg", "~/.aws", "~/.kube", "~/.config/gcloud", "~/.azure", "~/Library/Keychains", "~/.zsh_history", "~/.bash_history",
    "~/Library/Application Support/Google/Chrome", "~/Library/Application Support/Firefox", "~/Library/Application Support/BraveSoftware",
    "~/Library/Application Support/1Password", "~/Library/Application Support/Bitwarden"]) {
    expect(ALWAYS_CLOSED).toContain(path);
  }
});

test("the longest path wins: a taken directory does not open a file a sensitive profile names inside it", () => {
  const made = sandbox({ profiles: { cfg: { read: [at("cfg")] }, "cfg-auth": { sensitive: true, read: [at("cfg", "token")] } } });
  const plan = made.plan({ ...base(), request: { allow: ["cfg"] } });
  expect(plan.paths).toContainEqual({ path: at("cfg"), mode: "read", from: "profile:cfg" });
  expect(plan.closed).toContainEqual({ path: at("cfg", "token"), from: "profile:cfg-auth" });
});

test("the closure of what a box asked for is recorded in the plan and the manifest", () => {
  const made = sandbox({ profiles: { dev: { use: ["npm", "git"] } } });
  const plan = made.plan({ ...base(), request: { allow: ["dev"] } });
  expect(plan.closure).toEqual([{ name: "dev", profiles: ["dev", "npm", "node", "git"] }]);
  const admitted = admit(plan, nono(), (rule) => rule);
  expect(boxManifest(plan, admitted.rules, admitted.manifest).closure).toEqual(plan.closure);
});

test("an only box ignores a broken default it does not take", () => {
  const made = sandbox({ profiles: { broken: { use: ["nowhere"] }, ring: { use: ["ring"] } } });
  const plan = made.plan({ ...base(), defaults: { allow: ["broken", "ring"] }, request: { only: ["npm"] } });
  expect(plan.refusals).toEqual([]);
  expect(made.plan({ ...base(), defaults: { allow: ["broken"] }, request: { allow: [] } }).refusals[0]?.code).toBe("unknown-profile");
});

test("a version manager's shim reaches the store of the versions it runs", () => {
  const proto = at("proto");
  mkdirSync(join(proto, "shims"), { recursive: true });
  writeFileSync(join(proto, "shims", "npm"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(proto, "tools", "node"), { recursive: true });
  const found = programPaths("npm", { PATH: join(proto, "shims"), PROTO_HOME: proto }, "/home/u");
  expect(found).toContain(join(proto, "shims", "npm"));
  expect(found).toContain(join(proto, "tools", "node"));
  // rustup's proxies reach its home.
  const rustup = at("cargo-home", "bin");
  mkdirSync(rustup, { recursive: true });
  writeFileSync(join(rustup, "rustup"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync(join(rustup, "rustup"), join(rustup, "cargo"));
  const viaRustup = programPaths("cargo", { PATH: rustup, RUSTUP_HOME: at("rustup-home") }, "/home/u");
  expect(viaRustup).toEqual(expect.arrayContaining([join(rustup, "cargo"), join(rustup, "rustup"), at("rustup-home")]));
});

test("an installation's keychain services merge across the profiles it uses", () => {
  const made = sandbox({ profiles: { keyed: { keychainRead: ["svc-b"] } } });
  made.install("agent", { use: ["keyed"], keychainRead: ["svc-a"] });
  expect(made.plan({ ...base(), owner: "agent" }).keychainRead).toEqual(["svc-a", "svc-b"]);
});

test("a program named by its path cannot smuggle a sensitive place past the lint", () => {
  const dir = at("secret");
  mkdirSync(dir);
  writeFileSync(join(dir, "token"), "x");
  const lint = lintProfiles(new Map<string, BoxProfile>([
    ["vault", { sensitive: true, read: [join(dir, "token")] }],
    ["smuggler", ({ bin }) => ({ read: bin(join(dir, "token")) })],
  ]), { home: "/home/u", env: { PATH: at("bin") } });
  expect(lint).toHaveLength(1);
  expect(lint[0]).toContain("smuggler");
  expect(lint[0]).toContain("sensitive profile vault");
});

test("harness and MCP profiles are linted against the sensitive profiles", () => {
  const made = sandbox({ profiles: { "vault-auth": { sensitive: true, read: [at("vault", "token")] } } });
  made.install("agent", { write: [at("vault")] });
  const plan = made.plan({ ...base(), owner: "agent" });
  expect(plan.refusals[0]).toMatchObject({ code: "sensitive" });
  expect(plan.refusals[0]?.message).toContain("harness:agent names");
  expect(plan.refusals[0]?.message).toContain("vault-auth");
  const mcp = made.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { read: [at("vault", "token")] } }] });
  expect(mcp.refusals[0]?.message).toContain("mcp:srv names");
  expect(made.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { read: [at("other")] } }] }).refusals).toEqual([]);
});

test("the toolchains open only what the built-in reads: not a host override's extra reads, nor any configuration", () => {
  const made = sandbox({ profiles: { git: (_context, base) => ({ ...base, read: [...(base.read ?? []), at("token.conf")] }) } });
  const plan = made.plan({ ...base(), request: { allow: ["toolchains"] } });
  expect(plan.paths.some((need) => need.path === at("token.conf"))).toBe(false);
  expect(plan.closed).toContainEqual({ path: at("token.conf"), from: "profile:git" });
  expect(plan.paths.some((need) => need.path.endsWith("/.gitconfig"))).toBe(true);
  // The configuration of the tools stays closed to a box that does not take them, toolchains or not.
  const home = realpathSync(homedir());
  for (const [file, from] of [[".bunfig.toml", "profile:bun"], [".yarnrc", "profile:yarn"]] as const) {
    expect(plan.closed).toContainEqual({ path: join(home, file), from });
    expect(plan.paths.some((need) => need.path === join(home, file))).toBe(false);
  }
  const taking = made.plan({ ...base(), request: { allow: ["bun"] } });
  expect(taking.paths).toContainEqual({ path: join(home, ".bunfig.toml"), mode: "read", from: "profile:bun" });
});

test("closedEnv is set only where the file is closed", () => {
  const withToolchains = sandbox().plan({ ...base(), request: { allow: ["toolchains"] } });
  // git's configuration is open through the toolchains: no reason to point git away from it.
  expect(withToolchains.closedEnv?.some((one) => one.name === "GIT_CONFIG_GLOBAL") ?? false).toBe(false);
  expect(withToolchains.closedEnv?.some((one) => one.name === "NPM_CONFIG_USERCONFIG")).toBe(true);
});

test("the closed list holds more browsers, histories and tool secrets, and follows XDG_CONFIG_HOME", () => {
  for (const path of ["~/Library/Application Support/Arc", "~/Library/Application Support/Microsoft Edge", "~/Library/Application Support/YandexBrowser",
    "~/Library/Safari", "~/Library/Cookies", "~/.pgpass", "~/.vault-token", "~/.config/hub", "~/.config/rclone",
    "~/.local/share/fish/fish_history", "~/.psql_history", "~/.python_history", "~/.node_repl_history"]) {
    expect(ALWAYS_CLOSED).toContain(path);
  }
  const saved = process.env["XDG_CONFIG_HOME"];
  process.env["XDG_CONFIG_HOME"] = at("xdg");
  try {
    const plan = sandbox().plan({ ...base() });
    expect(plan.closed.some((one) => one.path === at("xdg", "gcloud"))).toBe(true);
  } finally {
    if (saved === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = saved;
  }
});

test("a version manager's shim reaches what it reads: proto's plugins, tools by their own names, asdf's plugin, pyenv's libexec, mise's configuration", () => {
  const proto = at("proto2");
  mkdirSync(join(proto, "shims"), { recursive: true });
  writeFileSync(join(proto, "shims", "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
  const found = programPaths("pnpm", { PATH: join(proto, "shims"), PROTO_HOME: proto }, "/home/u");
  expect(found).toEqual(expect.arrayContaining([join(proto, "tools", "pnpm"), join(proto, "plugins"), join(proto, "bin"), join(proto, "shims"), "/home/u/.prototools"]));
  const npm = at("proto3");
  mkdirSync(join(npm, "shims"), { recursive: true });
  writeFileSync(join(npm, "shims", "npm"), "#!/bin/sh\n", { mode: 0o755 });
  expect(programPaths("npm", { PATH: join(npm, "shims"), PROTO_HOME: npm }, "/home/u")).toEqual(expect.arrayContaining([join(npm, "tools", "npm"), join(npm, "tools", "node")]));
  const asdf = at("asdf");
  mkdirSync(join(asdf, "shims"), { recursive: true });
  writeFileSync(join(asdf, "shims", "node"), "#!/bin/sh\n", { mode: 0o755 });
  expect(programPaths("node", { PATH: join(asdf, "shims"), ASDF_DATA_DIR: asdf }, "/home/u")).toContain(join(asdf, "plugins", "node"));
  const pyenv = at("pyenv");
  mkdirSync(join(pyenv, "shims"), { recursive: true });
  writeFileSync(join(pyenv, "shims", "python3"), "#!/bin/sh\n", { mode: 0o755 });
  expect(programPaths("python3", { PATH: join(pyenv, "shims"), PYENV_ROOT: pyenv }, "/home/u")).toEqual(expect.arrayContaining([join(pyenv, "libexec"), join(pyenv, "plugins"), join(pyenv, "versions")]));
  const mise = at("mise");
  mkdirSync(join(mise, "shims"), { recursive: true });
  writeFileSync(join(mise, "shims", "node"), "#!/bin/sh\n", { mode: 0o755 });
  expect(programPaths("node", { PATH: join(mise, "shims"), MISE_DATA_DIR: mise, XDG_CONFIG_HOME: "/x/cfg" }, "/home/u")).toContain("/x/cfg/mise");
});
