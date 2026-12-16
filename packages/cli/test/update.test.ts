/**
 * update.test.ts — unit and integration tests for `niwa update`.
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  NiwaUpdateApplication,
  acquireUpdateLock,
  applyClientUpdate,
  applyHomeUpdate,
  buildGlobalUpdateCommand,
  builtinHelp,
  classifyDependencySpec,
  classifyGlobalInstallPath,
  compareVersions,
  detectCliInstallSource,
  formatUpdatedSpec,
  inspectHomeWorkspace,
  isDistTag,
  isManagedNiwaPackage,
  normalizeRegistryUrl,
  parseUpdateArgs,
  parseVersion,
  pruneStagedClientReleases,
  resolveLatestRegistryVersion,
  resolveRegistryUrl,
  resolveRegistryVersions,
  runUpdateCommand,
} from "@niwa-labs/cli";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `niwa-update-test-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version parsing, comparison, dist-tags, and spec classification", () => {
  expect(parseVersion("0.10.2")).toBe("0.10.2");
  expect(parseVersion("1.2.3-rc.1")).toBe("1.2.3-rc.1");
  expect(() => parseVersion("not-a-version")).toThrow();

  expect(compareVersions("0.10.1", "0.10.2")).toBeLessThan(0);
  expect(compareVersions("0.10.2", "0.10.2")).toBe(0);
  expect(compareVersions("0.11.0", "0.10.9")).toBeGreaterThan(0);
  expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBeLessThan(0);
  expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBeLessThan(0);

  expect(isDistTag("latest")).toBe(true);
  expect(isDistTag("next")).toBe(true);
  expect(isDistTag("branch-test")).toBe(true);
  expect(isDistTag("0.10.2")).toBe(false);

  expect(classifyDependencySpec("^0.10.1")).toEqual({ kind: "registry", prefix: "^", version: "0.10.1" });
  expect(classifyDependencySpec("~0.6.0")).toEqual({ kind: "registry", prefix: "~", version: "0.6.0" });
  expect(classifyDependencySpec("0.6.0")).toEqual({ kind: "registry", prefix: "", version: "0.6.0" });
  expect(classifyDependencySpec(">=0.6.0")).toEqual({ kind: "registry", prefix: ">=", version: "0.6.0" });
  expect(classifyDependencySpec("latest")).toEqual({ kind: "registry", prefix: "^" });
  expect(classifyDependencySpec("workspace:*")).toEqual({ kind: "local", reason: "workspace" });
  expect(classifyDependencySpec("link:../niwa")).toEqual({ kind: "local", reason: "link" });
  expect(classifyDependencySpec("file:./local.tgz")).toEqual({ kind: "local", reason: "file" });
  expect(classifyDependencySpec("git+https://github.com/niwa-labs/niwa.git")).toEqual({ kind: "local", reason: "git" });

  expect(formatUpdatedSpec("^0.10.1", "0.10.2")).toBe("^0.10.2");
  expect(formatUpdatedSpec("~0.6.0", "0.6.1")).toBe("~0.6.1");
  expect(formatUpdatedSpec("0.6.0", "0.6.1")).toBe("0.6.1");
  expect(formatUpdatedSpec(">=0.6.0", "0.6.1")).toBe(">=0.6.1");
  expect(formatUpdatedSpec("latest", "0.6.1")).toBe("^0.6.1");
  expect(() => formatUpdatedSpec("link:../niwa", "0.10.2")).toThrow();

  expect(isManagedNiwaPackage("@niwa-labs/niwa")).toBe(true);
  expect(isManagedNiwaPackage("@niwa-labs/niwa-rin")).toBe(true);
  expect(isManagedNiwaPackage("@niwa-labs/niwa-mcode-stack")).toBe(true);
  expect(isManagedNiwaPackage("@niwa-labs/ncode")).toBe(false);
  expect(isManagedNiwaPackage("zod")).toBe(false);
});

test("registry URL resolution honors flags, env, and .npmrc scoped override", () => {
  const dir = makeTempDir("npmrc");
  const home = join(dir, "niwa-home");
  const userHome = join(dir, "user-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  writeFileSync(join(userHome, ".npmrc"), "registry=https://user.example.com\n");
  expect(resolveRegistryUrl({ env: {}, home, userHome })).toBe("https://user.example.com/");

  writeFileSync(
    join(home, ".npmrc"),
    "registry=https://home.example.com\n@niwa-labs:registry=https://scoped.example.com/npm\n",
  );
  expect(resolveRegistryUrl({ env: {}, home, userHome })).toBe("https://scoped.example.com/npm/");
  expect(resolveRegistryUrl({ env: { NIWA_NPM_REGISTRY: "https://env.example.com" }, home, userHome })).toBe(
    "https://env.example.com/",
  );
  expect(
    resolveRegistryUrl({ registry: "http://127.0.0.1:4873", env: { NIWA_NPM_REGISTRY: "https://env.example.com" }, home, userHome }),
  ).toBe("http://127.0.0.1:4873/");
  expect(() => normalizeRegistryUrl("ftp://invalid.example.com")).toThrow();
});

test("registry client resolves dist-tags via shortcut and packument fallback over HTTP", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/-/package/%40niwa-labs%2Fniwa/dist-tags") {
        return Response.json({ latest: "0.10.2", next: "0.11.0-rc.1" });
      }
      if (url.pathname === "/-/package/%40niwa-labs%2Fniwa-rin/dist-tags") {
        // Simulate a registry without the dist-tags shortcut.
        return new Response("Not Found", { status: 404 });
      }
      if (url.pathname === "/%40niwa-labs%2Fniwa-rin") {
        return Response.json({ name: "@niwa-labs/niwa-rin", "dist-tags": { latest: "0.6.1" } });
      }
      if (url.pathname === "/-/package/%40niwa-labs%2Fniwa-broken/dist-tags") {
        return Response.json({ latest: "0.7.0-alpha.1" });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  servers.push(server);
  const registry = `http://127.0.0.1:${String(server.port)}/`;

  expect(await resolveLatestRegistryVersion("@niwa-labs/niwa", "latest", { registry })).toBe("0.10.2");
  expect(await resolveLatestRegistryVersion("@niwa-labs/niwa", "next", { registry })).toBe("0.11.0-rc.1");
  expect(await resolveLatestRegistryVersion("@niwa-labs/niwa-rin", "latest", { registry })).toBe("0.6.1");
  await expect(resolveLatestRegistryVersion("@niwa-labs/niwa-broken", "latest", { registry })).rejects.toThrow(
    "prerelease",
  );

  const batch = await resolveRegistryVersions(
    ["@niwa-labs/niwa", "@niwa-labs/niwa-rin", "@niwa-labs/niwa-missing"],
    "latest",
    { registry },
  );
  expect(batch.get("@niwa-labs/niwa")).toEqual({ ok: true, version: "0.10.2" });
  expect(batch.get("@niwa-labs/niwa-rin")).toEqual({ ok: true, version: "0.6.1" });
  expect(batch.get("@niwa-labs/niwa-missing")?.ok).toBe(false);
});

test("CLI install source detection classifies home-local, staged-client, global managers, and source checkouts", async () => {
  expect(classifyGlobalInstallPath("/Users/a/.bun/install/global/node_modules/@niwa-labs/niwa")).toBe("bun-global");
  expect(classifyGlobalInstallPath("/opt/homebrew/lib/node_modules/@niwa-labs/niwa")).toBe("npm-global");
  expect(classifyGlobalInstallPath("/Users/a/Library/pnpm/global/5/node_modules/@niwa-labs/niwa")).toBe("pnpm-global");
  expect(classifyGlobalInstallPath("/Users/a/.config/yarn/global/node_modules/@niwa-labs/niwa")).toBe("yarn-global");

  expect(buildGlobalUpdateCommand("bun-global", "0.10.2").display).toBe("bun add --global @niwa-labs/niwa@0.10.2");
  expect(buildGlobalUpdateCommand("npm-global", "0.10.2", "https://custom.example.com/").display).toBe(
    "npm install --global @niwa-labs/niwa@0.10.2 --registry https://custom.example.com/",
  );

  // Home-local install.
  const home = makeTempDir("home-local");
  const homePkg = join(home, "node_modules", "@niwa-labs", "niwa");
  mkdirSync(join(homePkg, "bin"), { recursive: true });
  writeFileSync(join(homePkg, "package.json"), JSON.stringify({ name: "@niwa-labs/niwa", version: "0.10.1" }));
  const homeEntry = join(homePkg, "bin", "niwa.ts");
  writeFileSync(homeEntry, "#!/usr/bin/env bun\n");

  const homeDetected = await detectCliInstallSource({ entryFile: homeEntry, home, env: {} });
  expect(homeDetected.kind).toBe("home-local");
  expect(homeDetected.currentVersion).toBe("0.10.1");

  // Staged client install (`NIWA_CLIENT_BIN` + `NIWA_CLIENT_ROOT`).
  const store = makeTempDir("staged-store");
  const release = join(store, "release-abc123");
  const stagedPkg = join(release, "packages", "niwa");
  mkdirSync(join(stagedPkg, "bin"), { recursive: true });
  writeFileSync(join(stagedPkg, "package.json"), JSON.stringify({ name: "@niwa-labs/niwa", version: "0.10.1" }));
  const stagedEntry = join(stagedPkg, "bin", "niwa.ts");
  writeFileSync(stagedEntry, "#!/usr/bin/env bun\n");
  const binPath = join(store, "bin", "niwa");

  const stagedDetected = await detectCliInstallSource({
    entryFile: stagedEntry,
    home,
    env: { NIWA_CLIENT_BIN: binPath, NIWA_CLIENT_ROOT: release },
  });
  expect(stagedDetected.kind).toBe("staged-client");
  if (stagedDetected.kind === "staged-client") {
    expect(stagedDetected.clientBin).toBe(binPath);
    expect(stagedDetected.storeDir).toBe(realpathSync(store));
  }

  // Monorepo source checkout.
  const repo = makeTempDir("source-repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "packages", "niwa", "bin"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "niwa-workspace", workspaces: ["packages/*"] }));
  writeFileSync(
    join(repo, "packages", "niwa", "package.json"),
    JSON.stringify({ name: "@niwa-labs/niwa", version: "0.10.1" }),
  );
  const repoEntry = join(repo, "packages", "niwa", "bin", "niwa.ts");
  writeFileSync(repoEntry, "#!/usr/bin/env bun\n");

  const sourceDetected = await detectCliInstallSource({ entryFile: repoEntry, home, env: {} });
  expect(sourceDetected.kind).toBe("source-build");
});

test("inspectHomeWorkspace discovers core, plugins, custom packages, and skips local overrides", () => {
  const home = makeTempDir("home-inspect");
  writeFileSync(
    join(home, "package.json"),
    JSON.stringify(
      {
        name: "my-niwa-home",
        private: true,
        dependencies: {
          "@niwa-labs/niwa": "^0.10.1",
          "@niwa-labs/niwa-rin": "^0.6.0",
          "@niwa-labs/niwa-apps": "link:../plugins/packages/apps",
          "my-custom-plugin": "~1.0.0",
          zod: "^4.0.0",
        },
        niwa: { update: { packages: ["my-custom-plugin"] } },
      },
      null,
      2,
    ),
  );
  mkdirSync(join(home, "node_modules", "@niwa-labs", "niwa"), { recursive: true });
  writeFileSync(
    join(home, "node_modules", "@niwa-labs", "niwa", "package.json"),
    JSON.stringify({ name: "@niwa-labs/niwa", version: "0.10.1" }),
  );
  mkdirSync(join(home, "node_modules", "@niwa-labs", "niwa-rin"), { recursive: true });
  writeFileSync(
    join(home, "node_modules", "@niwa-labs", "niwa-rin", "package.json"),
    JSON.stringify({ name: "@niwa-labs/niwa-rin", version: "0.6.0" }),
  );
  writeFileSync(join(home, "host.ts"), "export default [];\n");

  const snap = inspectHomeWorkspace(home);
  expect(snap.present).toBe(true);
  expect(snap.compositionFile).toBe(join(home, "host.ts"));
  expect(snap.packages.map((p) => p.name)).toEqual([
    "@niwa-labs/niwa",
    "@niwa-labs/niwa-apps",
    "@niwa-labs/niwa-rin",
    "my-custom-plugin",
  ]);
  expect(snap.packages.find((p) => p.name === "@niwa-labs/niwa-apps")?.localOverrideReason).toBe("link");
  expect(snap.packages.find((p) => p.name === "@niwa-labs/niwa")?.role).toBe("core");
  expect(snap.packages.find((p) => p.name === "@niwa-labs/niwa-rin")?.role).toBe("plugin");
});

test("applyHomeUpdate updates package.json, validates, and rolls back cleanly on failure", async () => {
  const home = makeTempDir("home-apply");
  const initialManifest =
    JSON.stringify(
      {
        name: "home",
        private: true,
        dependencies: {
          "@niwa-labs/niwa": "^0.10.1",
          "@niwa-labs/niwa-rin": "~0.6.0",
        },
      },
      null,
      2,
    ) + "\n";
  writeFileSync(join(home, "package.json"), initialManifest);
  writeFileSync(join(home, "bun.lock"), "original-lock\n");

  // 1. Failure triggers automatic rollback of package.json and bun.lock.
  let restoreCalled = false;
  await expect(
    applyHomeUpdate({
      home,
      targets: [
        { name: "@niwa-labs/niwa", section: "dependencies", targetVersion: "0.10.2" },
        { name: "@niwa-labs/niwa-rin", section: "dependencies", targetVersion: "0.6.1" },
      ],
      runCommand: async (cmd) => {
        if (cmd.includes("--frozen-lockfile")) {
          restoreCalled = true;
          return;
        }
        writeFileSync(join(home, "bun.lock"), "mutated-lock\n");
        throw new Error("simulated network failure");
      },
    }),
  ).rejects.toThrow("rolled back cleanly");

  expect(restoreCalled).toBe(true);
  expect(readFileSync(join(home, "package.json"), "utf8")).toBe(initialManifest);
  expect(readFileSync(join(home, "bun.lock"), "utf8")).toBe("original-lock\n");

  // 2. Successful apply updates specs preserving ^ / ~ prefixes and leaves no backup directory behind.
  const phases: string[] = [];
  await applyHomeUpdate({
    home,
    targets: [
      { name: "@niwa-labs/niwa", section: "dependencies", targetVersion: "0.10.2" },
      { name: "@niwa-labs/niwa-rin", section: "dependencies", targetVersion: "0.6.1" },
    ],
    onPhase: (phase) => phases.push(phase),
    runCommand: async () => {
      mkdirSync(join(home, "node_modules", "@niwa-labs", "niwa"), { recursive: true });
      writeFileSync(
        join(home, "node_modules", "@niwa-labs", "niwa", "package.json"),
        JSON.stringify({ name: "@niwa-labs/niwa", version: "0.10.2" }),
      );
      mkdirSync(join(home, "node_modules", "@niwa-labs", "niwa-rin"), { recursive: true });
      writeFileSync(
        join(home, "node_modules", "@niwa-labs", "niwa-rin", "package.json"),
        JSON.stringify({ name: "@niwa-labs/niwa-rin", version: "0.6.1" }),
      );
    },
    validatePackages: async () => {},
  });

  const updated = JSON.parse(readFileSync(join(home, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  expect(updated.dependencies["@niwa-labs/niwa"]).toBe("^0.10.2");
  expect(updated.dependencies["@niwa-labs/niwa-rin"]).toBe("~0.6.1");
  expect(phases).toEqual(["staging", "installing", "validating"]);
});

test("acquireUpdateLock prevents concurrent updates and reclaims stale dead-PID locks", () => {
  const dir = makeTempDir("lock");
  const release = acquireUpdateLock(dir);
  try {
    expect(() => acquireUpdateLock(dir)).toThrow("already running");
  } finally {
    release();
  }

  // Write a stale lock owned by a non-existent PID and verify reclamation.
  writeFileSync(join(dir, ".niwa-update.lock"), JSON.stringify({ pid: 999_999_999, startedAt: 1 }));
  const reclaimed = acquireUpdateLock(dir);
  reclaimed();
  expect(existsSync(join(dir, ".niwa-update.lock"))).toBe(false);
});

test("applyClientUpdate atomically swaps staged-client launcher and prunes old releases", async () => {
  const root = makeTempDir("staged-apply");
  const storeDir = join(root, "share");
  const binDir = join(root, "bin");
  const clientBin = join(binDir, "niwa");
  const old1 = join(storeDir, "release-0.9.0");
  const old2 = join(storeDir, "release-0.10.1");
  mkdirSync(old1, { recursive: true });
  mkdirSync(old2, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(clientBin, "#!/bin/sh\necho old\n", { mode: 0o755 });

  const result = await applyClientUpdate({
    source: {
      kind: "staged-client",
      packageRoot: join(old2, "node_modules", "@niwa-labs", "niwa"),
      currentVersion: "0.10.1",
      clientBin,
      clientRoot: old2,
      storeDir,
    },
    targetVersion: "0.10.2",
    runPackageManager: async (_cmd, cwd) => {
      const pkgDir = join(cwd!, "node_modules", "@niwa-labs", "niwa");
      mkdirSync(join(pkgDir, "bin"), { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@niwa-labs/niwa", version: "0.10.2" }));
      writeFileSync(join(pkgDir, "bin", "niwa.ts"), "#!/usr/bin/env bun\n");
    },
    validateStagedRelease: async () => {},
  });

  expect(result.updated).toBe(true);
  expect(result.releaseDir).toBe(join(storeDir, "release-0.10.2"));
  const launcher = readFileSync(clientBin, "utf8");
  expect(launcher).toContain(`export NIWA_CLIENT_ROOT='${join(storeDir, "release-0.10.2")}'`);
  expect(launcher).toContain("node_modules/@niwa-labs/niwa/bin/niwa.ts");
  // Keeping default 2 releases (0.10.2 + newest rollback); oldest is pruned.
  expect(existsSync(join(storeDir, "release-0.10.2"))).toBe(true);
  expect(pruneStagedClientReleases(storeDir, "release-0.10.2", 2)).toEqual([]);
});

test("NiwaUpdateApplication and runUpdateCommand coordinate check, confirm, apply, scope, and restart", async () => {
  const home = makeTempDir("app-flow");
  const makeApp = (opts: { only?: "all" | "plugins"; hostRunning?: boolean; activeRuns?: number } = {}) => {
    let appliedHome: readonly unknown[] = [];
    let appliedCli = false;
    let restartedHost = false;

    const app = new NiwaUpdateApplication(
      { home, only: opts.only ?? "all" },
      {
        detectCliSource: async () => ({
          kind: "bun-global",
          packageRoot: "/Users/test/.bun/install/global/node_modules/@niwa-labs/niwa",
          currentVersion: "0.10.1",
        }),
        inspectHome: () => ({
          home,
          present: true,
          manifestPath: join(home, "package.json"),
          compositionFile: join(home, "host.ts"),
          hasLockfile: true,
          packages: [
            {
              name: "@niwa-labs/niwa",
              section: "dependencies",
              role: "core",
              spec: "^0.10.1",
              installedVersion: "0.10.1",
            },
            {
              name: "@niwa-labs/niwa-rin",
              section: "dependencies",
              role: "plugin",
              spec: "^0.6.0",
              installedVersion: "0.6.0",
            },
            {
              name: "@niwa-labs/niwa-apps",
              section: "dependencies",
              role: "plugin",
              spec: "link:../apps",
              localOverrideReason: "link",
            },
          ],
        }),
        resolveVersions: async (pkgs) =>
          new Map(
            pkgs.map((pkg) => [
              pkg,
              pkg === "@niwa-labs/niwa"
                ? { ok: true as const, version: "0.10.2" }
                : { ok: true as const, version: "0.6.1" },
            ]),
          ),
        inspectHost: async () =>
          opts.hostRunning
            ? { running: true, pid: 4242, version: "0.10.1", activeWorkflowRuns: opts.activeRuns ?? 0 }
            : { running: false },
        applyHome: async (o) => {
          appliedHome = o.targets;
        },
        applyClient: async () => {
          appliedCli = true;
          return { updated: true, launcherCommand: ["bun", "/global/niwa.ts"] };
        },
        restartHost: async (o) => {
          if (!o.force && (opts.activeRuns ?? 0) > 0) {
            return { restarted: false, skippedReason: "1 active workflow run(s) are in flight" };
          }
          restartedHost = true;
          return { restarted: true, pid: 5151, version: "0.10.2" };
        },
      },
    );
    return { app, state: () => ({ appliedHome, appliedCli, restartedHost }) };
  };

  // 1. --check never applies updates.
  {
    const { app, state } = makeApp({ hostRunning: true });
    let out = "";
    const code = await runUpdateCommand(["--check", "--json"], {
      home,
      application: app,
      interactive: false,
      write: (s) => {
        out += s;
      },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { ok: boolean; applied: boolean; plan: { hasUpdates: boolean } };
    expect(parsed.ok).toBe(true);
    expect(parsed.applied).toBe(false);
    expect(parsed.plan.hasUpdates).toBe(true);
    expect(state().appliedHome).toEqual([]);
    expect(state().appliedCli).toBe(false);
  }

  // 2. Non-interactive without --yes does not mutate.
  {
    const { app, state } = makeApp();
    let out = "";
    const code = await runUpdateCommand([], {
      home,
      application: app,
      interactive: false,
      write: (s) => {
        out += s;
      },
    });
    expect(code).toBe(0);
    expect(out).toContain("--yes");
    expect(state().appliedCli).toBe(false);
  }

  // 3. --yes --restart updates home + CLI and restarts idle host.
  {
    const { app, state } = makeApp({ hostRunning: true, activeRuns: 0 });
    let out = "";
    const code = await runUpdateCommand(["--yes", "--restart", "--human"], {
      home,
      application: app,
      interactive: false,
      write: (s) => {
        out += s;
      },
    });
    expect(code).toBe(0);
    expect(state().appliedHome).toHaveLength(2);
    expect(state().appliedCli).toBe(true);
    expect(state().restartedHost).toBe(true);
    expect(out).toContain("Updated 2 home package(s)");
    expect(out).toContain("Restarted host (pid 5151 (v0.10.2))");
  }

  // 4. --only plugins skips core and CLI.
  {
    const { app, state } = makeApp({ only: "plugins" });
    const plan = await app.inspect();
    expect(plan.cli.status).toBe("excluded");
    expect(plan.home.packages.find((p) => p.name === "@niwa-labs/niwa")?.status).toBe("excluded");
    expect(plan.home.packages.find((p) => p.name === "@niwa-labs/niwa-rin")?.status).toBe("update");
    const outcome = await app.apply(plan);
    expect(outcome.updatedHomePackages.map((p) => p.name)).toEqual(["@niwa-labs/niwa-rin"]);
    expect(state().appliedCli).toBe(false);
  }

  // 5. CLI flag parsing & offline help exist.
  expect(parseUpdateArgs(["--check", "--tag", "next", "--only=plugins", "--restart"])).toMatchObject({
    check: true,
    tag: "next",
    only: "plugins",
    restart: true,
  });
  expect(() => parseUpdateArgs(["--only", "bogus"])).toThrow();
  expect(builtinHelp("update")).toContain("niwa update");
});
