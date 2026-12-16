// Guest PATH sanitization in process sandboxes.
//
// What it proves:
//   1. nono drops closed, ungranted, non-existent, relative and home-enclosing PATH entries
//   2. nono resolves symlinked PATH directories to their canonical target when that target is
//      granted, drops symlinked directories whose target is ungranted, preserves order, and
//      deduplicates entries
//   3. custom harness-provided PATH directories holding a granted executable file (e.g. a
//      profile's `bin("node")`) stay intact, while non-executable file grants (e.g. `.gitconfig`)
//      do not admit their parent directory
//   4. the funnel (`prepareBox`, `spawnAgent`) and `admit` (`proc.run`) both deliver the
//      sanitized PATH, and `reproduce` matches launch
//   5. srt drops PATH entries covered by `closed` while leaving non-closed entries alone
//   6. live on macOS nono: Node `execFileSync` succeeds even when the requested PATH contains
//      closed, non-existent, and symlinked directories ahead of `/usr/bin`

import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { admit, boxSpec, nono, prepareBox, reproduce, sandbox, srt } from "@niwa-labs/sandbox";
import { live, tempDir } from "@niwa-labs/testing";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeRoot(prefix: string): Promise<string> {
  const dir = await realpath(await tempDir(prefix));
  dirs.push(dir);
  return dir;
}

test("nono filters closed, ungranted, non-existent, relative and home-enclosing PATH entries while canonicalizing granted symlinks", async () => {
  const root = await makeRoot("nono-path-sanitize");
  const work = join(root, "work");
  const grantedDir = join(root, "granted-bin");
  const realTarget = join(root, "real-target-bin");
  const grantedLink = join(root, "link-to-granted");
  const ungrantedDir = join(root, "ungranted-bin");
  const ungrantedLink = join(root, "link-to-ungranted");
  const closedRoot = join(root, "closed-tool");
  const closedBin = join(closedRoot, "bin");
  const plainFile = join(root, "not-a-dir");

  await mkdir(work);
  await mkdir(grantedDir);
  await mkdir(realTarget);
  await mkdir(ungrantedDir);
  await mkdir(closedBin, { recursive: true });
  await symlink(realTarget, grantedLink);
  await symlink(ungrantedDir, ungrantedLink);
  await writeFile(plainFile, "file");

  const rawPath = [
    "",
    "relative/bin",
    "~/bin",
    "/",
    homedir(),
    closedBin,
    "/pkg/env/global/bin",
    ungrantedDir,
    ungrantedLink,
    plainFile,
    grantedLink,
    grantedDir,
    realTarget, // duplicate of grantedLink's canonical target
    `${grantedDir}/`, // duplicate with trailing slash
    "/usr/bin",
    "/bin",
    "/usr/bin",
  ].join(":");

  const adapter = nono({ binary: "/usr/bin/nono" });
  const spec = boxSpec({
    cwd: work,
    read: [grantedDir, realTarget],
    closed: [closedRoot],
    env: { PATH: rawPath, KEEP: "yes" },
  });

  const manifest = adapter.manifest(spec);
  const expectedPath = [
    realTarget,
    grantedDir,
    await realpath("/usr/bin"),
    await realpath("/bin"),
  ];
  const dedupedExpected = [...new Set(expectedPath)].join(":");
  expect(manifest.env["PATH"]).toBe(dedupedExpected);
  expect(manifest.env["KEEP"]).toBe("yes");

  // `reproduce` carries the exact sanitized PATH.
  const rep = reproduce(adapter, spec, ["/usr/bin/true"], work);
  expect(rep.env["NIWA_BOX__PATH"]).toBe(dedupedExpected);
});

test("nono preserves harness PATH entries with granted executable files and ignores non-executable file grants", async () => {
  const root = await makeRoot("nono-path-exec-file");
  const work = join(root, "work");
  const nodeBin = join(root, "custom-node", "bin");
  const nodeReal = join(root, "node-store", "bin");
  const configDir = join(root, "config-only");
  const nodeLink = join(nodeBin, "node");
  const nodeTarget = join(nodeReal, "node");
  const configFile = join(configDir, ".gitconfig");

  await mkdir(work);
  await mkdir(nodeBin, { recursive: true });
  await mkdir(nodeReal, { recursive: true });
  await mkdir(configDir);
  await writeFile(nodeTarget, "#!/bin/sh\necho node\n");
  await chmod(nodeTarget, 0o755);
  await symlink(nodeTarget, nodeLink);
  await writeFile(configFile, "[user]\nname = test\n");

  const adapter = nono({ binary: "/usr/bin/nono" });
  const spec = boxSpec({
    cwd: work,
    // File-only grants as produced by a harness profile's `bin("node")` plus a non-executable config file.
    read: [nodeLink, nodeTarget, configFile],
    env: { PATH: [nodeBin, configDir, "/usr/bin", "/bin"].join(":") },
  });

  const manifest = adapter.manifest(spec);
  const entries = (manifest.env["PATH"] ?? "").split(":");
  expect(entries).toContain(nodeBin);
  expect(entries).not.toContain(configDir);
  expect(entries[0]).toBe(nodeBin);
});

test("nono omits PATH when spec.env has no PATH and yields empty string when every entry is ungranted", async () => {
  const root = await makeRoot("nono-path-empty");
  const adapter = nono({ binary: "/usr/bin/nono" });

  expect("PATH" in adapter.manifest(boxSpec({ cwd: root, env: { FOO: "bar" } })).env).toBe(false);
  expect(adapter.manifest(boxSpec({ cwd: root, env: { PATH: "/pkg/env/global/bin:relative" } })).env["PATH"]).toBe("");
});

test("prepareBox and admit deliver sanitized PATH for toolchains with symlinked and closed host PATH entries", async () => {
  const root = await makeRoot("nono-path-funnel");
  const work = join(root, "work");
  const realBin = join(root, "minimax", "bin");
  const aliasBin = join(root, "mavis", "bin");
  const grokHome = join(root, "grok");
  const grokBin = join(grokHome, "bin");
  const customNodeBin = join(root, "node-runtime", "bin");

  await mkdir(work);
  await mkdir(realBin, { recursive: true });
  await mkdir(join(root, "mavis"), { recursive: true });
  await symlink(realBin, aliasBin);
  await mkdir(grokBin, { recursive: true });
  await mkdir(customNodeBin, { recursive: true });
  await writeFile(join(customNodeBin, "node"), "#!/bin/sh\n");
  await chmod(join(customNodeBin, "node"), 0o755);

  const savedPath = process.env["PATH"];
  process.env["PATH"] = [grokBin, aliasBin, "/pkg/env/global/bin", "/usr/bin", "/bin"].join(":");
  try {
    const adapter = nono({ binary: "/usr/bin/nono" });
    const host = sandbox({ adapter });
    host.install("grok", { write: [grokHome] });
    host.install("pi", ({ bin }) => ({ read: [...bin(join(customNodeBin, "node"))] }));

    // 1. `admit` path (used by `proc.run`): host PATH has closed grokBin, symlink aliasBin, and absent /pkg/env/global/bin.
    const procPlan = host.plan({ cwd: work, defaults: { allow: ["toolchains"] }, network: false });
    const admitted = admit(procPlan, adapter, () => undefined, { env: { PATH: process.env["PATH"] } });
    const procEntries = (admitted.manifest.env["PATH"] ?? "").split(":");
    expect(procEntries).not.toContain(grokBin);
    expect(procEntries).not.toContain(aliasBin);
    expect(procEntries).not.toContain("/pkg/env/global/bin");
    expect(procEntries).toContain(realBin);

    // 2. `prepareBox` / `spawnAgent` path (used by harnesses like pi with custom nodeBin ahead of host PATH).
    const sessionPlan = host.plan({ owner: "pi", cwd: work, defaults: { allow: ["project", "toolchains"] }, network: false });
    const sessionAdmitted = admit(sessionPlan, adapter, () => undefined);
    const prepared = prepareBox(
      { cwd: work, env: { PATH: `${customNodeBin}:${process.env["PATH"]}` } },
      { sandbox: adapter, spec: sessionAdmitted.spec },
    );
    const sessionEntries = (prepared.manifest.env["PATH"] ?? "").split(":");
    expect(sessionEntries[0]).toBe(customNodeBin);
    expect(sessionEntries).toContain(realBin);
    expect(sessionEntries).not.toContain(grokBin);
    expect(sessionEntries).not.toContain(aliasBin);
    expect(sessionEntries).not.toContain("/pkg/env/global/bin");
  } finally {
    process.env["PATH"] = savedPath;
  }
});

test("srt drops PATH entries inside spec.closed and leaves non-closed entries untouched", async () => {
  const root = await makeRoot("srt-path-closed");
  const work = join(root, "work");
  const closedHome = join(root, "grok");
  const closedBin = join(closedHome, "bin");
  const aliasClosed = join(root, "grok-link");
  const openBin = join(root, "open-bin");

  await mkdir(work);
  await mkdir(closedBin, { recursive: true });
  await mkdir(openBin);
  await symlink(closedBin, aliasClosed);

  const adapter = srt();
  const manifest = adapter.manifest(boxSpec({
    cwd: work,
    closed: [closedHome],
    env: { PATH: [closedBin, aliasClosed, openBin, "/usr/bin", "/bin"].join(":") },
  }));
  expect(manifest.env["PATH"]).toBe([openBin, "/usr/bin", "/bin"].join(":"));
});

const liveNono = live && process.platform === "darwin" && (await nono().available());

test.skipIf(!liveNono)("live nono: Node execFileSync succeeds when requested PATH has closed, non-existent, and symlinked entries", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nono-live-path-")));
  dirs.push(root);
  const work = join(root, "work");
  const realBin = join(root, "real-bin");
  const linkBin = join(root, "link-bin");
  const closedDir = join(root, "closed-bin");
  await mkdir(work);
  await mkdir(realBin);
  await mkdir(closedDir);
  await symlink(realBin, linkBin);
  await writeFile(join(closedDir, "true"), "#!/bin/sh\nexit 99\n");
  await chmod(join(closedDir, "true"), 0o755);

  const adapter = nono();
  const bunPath = await realpath(process.execPath);
  const spec = boxSpec({
    cwd: work,
    read: [bunPath, realBin],
    closed: [closedDir],
    env: {
      PATH: [closedDir, "/pkg/env/global/bin", linkBin, "/usr/bin", "/bin"].join(":"),
    },
  });
  const box = await adapter.launch(spec, [
    bunPath,
    "-e",
    'const cp = require("node:child_process"); cp.execFileSync("true"); console.log(process.env.PATH);',
  ]);
  const [stdout, stderr, code] = await Promise.all([
    new Response(box.stdout).text(),
    new Response(box.stderr).text(),
    box.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const guestEntries = stdout.trim().split(":");
  expect(guestEntries).toContain(realBin);
  expect(guestEntries).not.toContain(linkBin);
  expect(guestEntries).not.toContain(closedDir);
  expect(guestEntries).not.toContain("/pkg/env/global/bin");
});
