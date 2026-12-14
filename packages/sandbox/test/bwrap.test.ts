// The Linux Bubblewrap (bwrap) sandbox adapter.
//
// What it proves:
//   1. bwrap refuses non-Linux platforms with BoxRefused before anything runs
//   2. the manifest is pure and deterministic, with an allow-list filesystem layout and isolation flags
//   3. network is binary: [] (--unshare-net) or ["*"] (open); host-filtered arrays are refused
//   4. unsupported features (listen, keychainRead, unixSocketBind, non-socket socket paths) are refused
//   5. closed paths outside granted/system roots need no flags; any overlap (including via symlinks) is refused
//   6. reproduce, launch, confinementOf, available(), and sandboxOf("bwrap") integrate cleanly
//
// Only the public API is used: "@niwa-labs/sandbox".

import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  BoxRefused,
  SandboxUnavailable,
  boxSpec,
  bwrap,
  confinementOf,
  reproduce,
  requireSandbox,
  sandboxOf,
  shellLine,
  useSandbox,
} from "@niwa-labs/sandbox";
import { tempDir } from "@niwa-labs/testing";

/** Find sequential `[flag, arg1, arg2]` triples in a flag array. */
function flagTriples(flags: readonly string[], flag: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === flag && i + 2 < flags.length) {
      out.push([flags[i + 1]!, flags[i + 2]!]);
      i += 2;
    }
  }
  return out;
}

test("bwrap refuses non-Linux platforms with BoxRefused", () => {
  for (const platform of ["darwin", "win32", "freebsd"] as const) {
    const adapter = bwrap({ platform });
    try {
      adapter.manifest(boxSpec({ cwd: "/work" }));
      throw new Error("expected BoxRefused");
    } catch (error) {
      expect(error).toBeInstanceOf(BoxRefused);
      const refused = error as BoxRefused;
      expect(refused.sandbox).toBe("bwrap");
      expect(refused.reasons).toEqual([{ code: "adapter", message: "bwrap is only supported on Linux" }]);
    }
  }
});

test("manifest is pure, deterministic, and builds the expected Linux allow-list flags", () => {
  const adapter = bwrap({ platform: "linux" });
  const spec = boxSpec({
    cwd: "/work/repo",
    read: ["/pkg", "/pkg/node_modules"],
    write: ["/work/repo/out", "~/.cache/tool"],
    env: { NIWA_TOKEN: "k3f9" },
  });

  const first = adapter.manifest(spec);
  const second = adapter.manifest(spec);
  expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  expect(first.sandbox).toBe("bwrap");
  expect(first.cwd).toBe("/work/repo");
  expect(first.env).toEqual({ NIWA_TOKEN: "k3f9" });

  // Isolation flags enabled by default.
  expect(first.flags).toContain("--die-with-parent");
  expect(first.flags).toContain("--new-session");
  expect(first.flags).toContain("--unshare-pid");
  expect(first.flags).toContain("--unshare-net");

  // Standard Linux runtime read-only mounts via --ro-bind-try.
  const roTry = flagTriples(first.flags, "--ro-bind-try").map(([src]) => src);
  expect(roTry).toEqual(expect.arrayContaining([
    "/usr", "/bin", "/sbin", "/lib", "/lib64",
    "/etc/alternatives", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d",
    "/etc/localtime", "/etc/timezone", "/etc/ssl", "/etc/ca-certificates", "/etc/pki",
    "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/gai.conf",
    "/etc/passwd", "/etc/group",
  ]));

  // Virtual filesystems and private /tmp tmpfs.
  const devAt = first.flags.indexOf("--dev");
  expect(devAt).toBeGreaterThan(-1);
  expect(first.flags[devAt + 1]).toBe("/dev");
  const procAt = first.flags.indexOf("--proc");
  expect(procAt).toBeGreaterThan(-1);
  expect(first.flags[procAt + 1]).toBe("/proc");
  const tmpfsAt = first.flags.indexOf("--tmpfs");
  expect(tmpfsAt).toBeGreaterThan(-1);
  expect(first.flags[tmpfsAt + 1]).toBe("/tmp");

  // User read-only and read-write mounts with ~ expanded.
  const cachePath = join(homedir(), ".cache/tool");
  expect(flagTriples(first.flags, "--ro-bind")).toEqual([
    ["/work/repo", "/work/repo"],
    ["/pkg", "/pkg"],
    ["/pkg/node_modules", "/pkg/node_modules"],
  ]);
  expect(flagTriples(first.flags, "--bind")).toEqual([
    ["/work/repo/out", "/work/repo/out"],
    [cachePath, cachePath],
  ]);

  // Mount ordering: --tmpfs /tmp before --ro-bind, and --ro-bind before --bind so writable subdirs win.
  const firstRoBind = first.flags.indexOf("--ro-bind");
  const firstBind = first.flags.indexOf("--bind");
  expect(tmpfsAt).toBeLessThan(firstRoBind);
  expect(firstRoBind).toBeLessThan(firstBind);

  // Working directory set with --chdir.
  const chdirAt = first.flags.indexOf("--chdir");
  expect(chdirAt).toBeGreaterThan(-1);
  expect(first.flags[chdirAt + 1]).toBe("/work/repo");
});

test("cwd and read paths covered by write are mounted read-write only, not shadowed read-only", () => {
  const adapter = bwrap({ platform: "linux" });
  const exact = adapter.manifest(boxSpec({ cwd: "/work/repo", write: ["/work/repo"] }));
  expect(flagTriples(exact.flags, "--ro-bind")).toEqual([]);
  expect(flagTriples(exact.flags, "--bind")).toEqual([["/work/repo", "/work/repo"]]);

  const childCwd = adapter.manifest(boxSpec({ cwd: "/work/repo/sub", read: ["/work/repo/docs", "/other"], write: ["/work/repo"] }));
  expect(flagTriples(childCwd.flags, "--ro-bind")).toEqual([["/other", "/other"]]);
  expect(flagTriples(childCwd.flags, "--bind")).toEqual([["/work/repo", "/work/repo"]]);
});

test("relative paths and ~ in cwd, read, and write are expanded before passing to bwrap", () => {
  const home = homedir();
  const adapter = bwrap({ platform: "linux" });
  const manifest = adapter.manifest(boxSpec({ cwd: "~/project", read: ["README.md"], write: ["out", "~/.cache"] }));
  expect(manifest.cwd).toBe(join(home, "project"));
  expect(flagTriples(manifest.flags, "--ro-bind")).toEqual([
    [join(home, "project"), join(home, "project")],
    [join(home, "project", "README.md"), join(home, "project", "README.md")],
  ]);
  expect(flagTriples(manifest.flags, "--bind")).toEqual([
    [join(home, "project", "out"), join(home, "project", "out")],
    [join(home, ".cache"), join(home, ".cache")],
  ]);
  expect(manifest.flags.some((flag) => flag.startsWith("~"))).toBe(false);
});

test("BwrapOptions toggles isolation flags and appends extraArgs", () => {
  const adapter = bwrap({
    platform: "linux",
    unsharePid: false,
    newSession: false,
    dieWithParent: false,
    tmpfsTmp: false,
    extraArgs: ["--unshare-uts", "--hostname", "box"],
  });
  const { flags } = adapter.manifest(boxSpec({ cwd: "/work" }));
  expect(flags).not.toContain("--unshare-pid");
  expect(flags).not.toContain("--new-session");
  expect(flags).not.toContain("--die-with-parent");
  expect(flags).not.toContain("--tmpfs");
  expect(flags).toContain("--dir");
  expect(flags.slice(-3)).toEqual(["--unshare-uts", "--hostname", "box"]);
});

test("policy reports allow-list reads, exact writes, devices, and network state", () => {
  const home = homedir();
  const adapter = bwrap({ platform: "linux" });
  const { policy } = adapter.manifest(boxSpec({
    cwd: "/work/repo",
    read: ["/pkg"],
    write: ["/work/repo", "~/.cache/app"],
    sockets: ["~/.niwa/host.sock"],
    net: ["*"],
  }));

  expect(policy.write).toEqual(["/work/repo", join(home, ".cache/app")]);
  expect(policy.devices).toEqual([
    "/dev/null", "/dev/zero", "/dev/full", "/dev/urandom",
    "/dev/random", "/dev/tty", "/dev/stdout", "/dev/stderr",
  ]);
  expect(policy.net).toEqual(["*"]);
  if (!("only" in policy.read)) throw new Error("bwrap reads must be an allow-list");
  expect(policy.read.only).toEqual(expect.arrayContaining([
    "/work/repo",
    "/pkg",
    join(home, ".cache/app"),
    join(home, ".niwa/host.sock"),
    "/usr",
    "/etc/ssl",
    "/dev/null",
  ]));
  expect(policy.read.only).not.toContain(home);
  expect(policy.write).not.toContain("/tmp");
});

test("net allows [] (--unshare-net) and ['*'] (open), and refuses host-filtered lists", () => {
  const adapter = bwrap({ platform: "linux" });

  const closedNet = adapter.manifest(boxSpec({ cwd: "/work", net: [] }));
  expect(closedNet.flags).toContain("--unshare-net");
  expect(closedNet.policy.net).toEqual([]);

  const openNet = adapter.manifest(boxSpec({ cwd: "/work", net: ["*"] }));
  expect(openNet.flags).not.toContain("--unshare-net");
  expect(openNet.policy.net).toEqual(["*"]);

  for (const filtered of [["api.example.com"], ["api.example.com", "registry.npmjs.org"], ["*", "api.example.com"]]) {
    expect(() => adapter.manifest(boxSpec({ cwd: "/work", net: filtered }))).toThrow(BoxRefused);
    try {
      adapter.manifest(boxSpec({ cwd: "/work", net: filtered }));
    } catch (error) {
      expect((error as BoxRefused).message).toContain('bwrap cannot filter network traffic by host; use none ([]) or open (["*"])');
    }
  }
});

test("unsupported features (listen, keychainRead, unixSocketBind) are refused with BoxRefused", () => {
  const adapter = bwrap({ platform: "linux" });

  expect(() =>
    adapter.manifest(boxSpec({ cwd: "/work", listen: { host: "127.0.0.1", port: 8080, from: "test" } })),
  ).toThrow(BoxRefused);

  expect(() =>
    adapter.manifest(boxSpec({ cwd: "/work", keychainRead: ["login"] })),
  ).toThrow(BoxRefused);
  // Empty keychainRead is equivalent to omitted.
  expect(adapter.manifest(boxSpec({ cwd: "/work", keychainRead: [] })).policy.keychainRead).toBeUndefined();

  expect(() =>
    adapter.manifest(boxSpec({ cwd: "/work", unixSocketBind: ["/tmp/sockdir"] })),
  ).toThrow(BoxRefused);
});

test("sockets are bind-mounted individually and refuse non-socket paths or closed overlaps", async () => {
  const adapter = bwrap({ platform: "linux" });
  const home = homedir();

  // Sibling closed file next to a socket is allowed because only the single socket path is mounted.
  const ok = adapter.manifest(boxSpec({
    cwd: "/work",
    sockets: ["~/.niwa/host.sock"],
    closed: ["~/.niwa/owner.token"],
  }));
  expect(flagTriples(ok.flags, "--bind")).toEqual([[join(home, ".niwa/host.sock"), join(home, ".niwa/host.sock")]]);
  expect(ok.policy.write).toEqual([]);

  // Closing the socket itself or its parent directory is refused.
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", sockets: ["~/.niwa/host.sock"], closed: ["~/.niwa/host.sock"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", sockets: ["~/.niwa/host.sock"], closed: ["~/.niwa"] }))).toThrow(BoxRefused);

  // Existing directory or regular file passed as a socket is refused fail-closed.
  const dir = await tempDir("bwrap-sock-check");
  const regularFile = join(dir, "not-a-socket");
  await writeFile(regularFile, "plain");
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", sockets: [dir] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", sockets: [regularFile] }))).toThrow(BoxRefused);
});

test("closed paths outside granted roots need no flag; overlaps with cwd, read, write, system paths, or symlinks are refused", async () => {
  const adapter = bwrap({ platform: "linux" });

  // Unmounted closed paths produce identical flags.
  const bare = adapter.manifest(boxSpec({ cwd: "/work" }));
  const withClosed = adapter.manifest(boxSpec({ cwd: "/work", closed: ["~/.ssh", "~/.niwa/owner.token", "/etc/shadow"] }));
  expect(withClosed.flags).toEqual(bare.flags);

  // Closed path inside or covering cwd, read, or write.
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", closed: ["/work/secret"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/work/sub", closed: ["/work"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/x", read: ["/home"], closed: ["/home/secret"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/x", read: ["/home/sub"], closed: ["/home"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/x", write: ["/home/.niwa"], closed: ["/home/.niwa/host.key"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/x", write: ["/home/.niwa/sub"], closed: ["/home/.niwa"] }))).toThrow(BoxRefused);

  // Closed path inside a system runtime mount.
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", closed: ["/usr/share/secret"] }))).toThrow(BoxRefused);
  expect(() => adapter.manifest(boxSpec({ cwd: "/work", closed: ["/etc/ssl/private"] }))).toThrow(BoxRefused);

  // Symlinked directory cannot smuggle a closed path.
  const dir = await tempDir("bwrap-link");
  await mkdir(join(dir, "real"));
  await symlink(join(dir, "real"), join(dir, "alias"));
  expect(() => adapter.manifest(boxSpec({ cwd: join(dir, "alias"), closed: [join(dir, "real", "host.key")] }))).toThrow(BoxRefused);
});

test("reproduce builds the exact bwrap argv, sterile launcher env, and no extra files", () => {
  const adapter = bwrap({ binary: "/usr/bin/bwrap", platform: "linux" });
  const spec = boxSpec({
    cwd: "/work",
    write: ["/work"],
    net: [],
    env: { HOME: "/home/u", SECRET: "s3 cret" },
  });
  const made = adapter.manifest(spec);
  const rep = reproduce(adapter, spec, ["/usr/bin/touch", "out.txt"], "/tmp/repro");

  expect(rep.argv[0]).toBe("/usr/bin/bwrap");
  expect(rep.argv.slice(1, 1 + made.flags.length)).toEqual(made.flags);
  expect(rep.argv[1 + made.flags.length]).toBe("--");
  expect(rep.argv.slice(2 + made.flags.length, 5 + made.flags.length)).toEqual([
    "/bin/sh",
    "-c",
    expect.stringContaining("exec /usr/bin/env"),
  ]);
  expect(rep.argv.slice(-4)).toEqual(["niwa-box", "/work", "/usr/bin/touch", "out.txt"]);
  expect(rep.cwd).toBe("/usr/share");
  expect(rep.env).toEqual({ PATH: "/usr/bin:/bin", NIWA_BOX__HOME: "/home/u", NIWA_BOX__SECRET: "s3 cret" });
  expect(rep.files).toEqual([]);
  expect(shellLine(rep)).toContain("NIWA_BOX__SECRET='s3 cret'");
});

test("confinementOf reports bwrap adapter, bwrap mechanism, possible nesting, and allow-list reads", () => {
  const adapter = bwrap({ platform: "linux" });
  const closedNet = adapter.manifest(boxSpec({ cwd: "/work", write: ["/work"] }));
  expect(confinementOf(adapter, closedNet, "/tmp/scratch", "linux")).toEqual({
    boxed: true,
    adapter: "bwrap",
    mechanism: "bwrap",
    nesting: "possible",
    readMode: "allow-list",
    write: ["/work"],
    net: "none",
    scratch: "/tmp/scratch",
  });

  const openNet = adapter.manifest(boxSpec({ cwd: "/work", write: ["/work"], net: ["*"] }));
  expect(confinementOf(adapter, openNet, "/tmp/scratch", "linux")).toMatchObject({
    adapter: "bwrap",
    mechanism: "bwrap",
    nesting: "possible",
    readMode: "allow-list",
    net: "open",
  });

  // Even without an explicit Linux platform argument, bwrap confinement reports bwrap semantics.
  expect(confinementOf({ name: "bwrap" }, {}, "/tmp/scratch", "darwin")).toEqual({
    boxed: true,
    adapter: "bwrap",
    mechanism: "bwrap",
    nesting: "possible",
    readMode: "allow-list",
    write: [],
    net: "none",
    scratch: "/tmp/scratch",
  });
});

test("available() returns false on non-Linux or missing binary, and probes on Linux", async () => {
  const dir = await tempDir("bwrap-avail");
  const okStub = join(dir, "bwrap-ok");
  await writeFile(okStub, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
  await chmod(okStub, 0o755);

  const failStub = join(dir, "bwrap-fail");
  await writeFile(failStub, "#!/bin/sh\nexit 1\n");
  await chmod(failStub, 0o755);

  // Non-Linux returns false immediately even with an executable binary.
  expect(await bwrap({ platform: "darwin", binary: okStub }).available()).toBe(false);
  expect(await bwrap({ platform: "win32", binary: okStub }).available()).toBe(false);

  // Missing binary returns false and stops requireSandbox / launch with SandboxUnavailable.
  const missing = bwrap({ platform: "linux", binary: "/nonexistent/bwrap" });
  expect(await missing.available()).toBe(false);
  await expect(requireSandbox(missing)).rejects.toBeInstanceOf(SandboxUnavailable);
  await expect(missing.launch(boxSpec({ cwd: dir }), ["/usr/bin/true"])).rejects.toBeInstanceOf(SandboxUnavailable);

  // Working Linux probe returns true; failing probe returns false.
  expect(await bwrap({ platform: "linux", binary: okStub }).available()).toBe(true);
  expect(await bwrap({ platform: "linux", binary: failStub }).available()).toBe(false);
});

test("launch isolates wrapper environment and enters guest cwd via insideBox", async () => {
  const dir = await tempDir("bwrap-launch");
  const work = join(dir, "work");
  await mkdir(work);
  const seen = join(dir, "wrapper-env");
  const stub = join(dir, "bwrap-stub");
  await writeFile(stub, `#!/bin/sh\nenv > '${seen}'\npwd -P > '${seen}-cwd'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  await chmod(stub, 0o755);

  const adapter = bwrap({ platform: "linux", binary: stub });
  const spec = boxSpec({ cwd: work, env: { PATH: "/usr/bin:/bin", MARKER: "guest-only" } });
  const box = await adapter.launch(spec, ["/bin/sh", "-c", 'printf "%s|%s" "$(pwd -P)" "$MARKER"']);
  box.stdin.end();
  const [stdout, code] = await Promise.all([new Response(box.stdout).text(), box.exited]);

  expect(code).toBe(0);
  expect(stdout).toBe(`${await realpath(work)}|guest-only`);
  const wrapperEnv = await readFile(seen, "utf8");
  expect(wrapperEnv).toContain("PATH=/usr/bin:/bin");
  expect(wrapperEnv).not.toContain("\nMARKER=");
  expect(wrapperEnv).toContain("NIWA_BOX__MARKER=guest-only");
  expect((await readFile(`${seen}-cwd`, "utf8")).trim().startsWith(await realpath(dir))).toBe(false);
});

test("sandboxOf and useSandbox support bwrap by name", () => {
  expect(sandboxOf("bwrap").name).toBe("bwrap");
  const custom = bwrap({ platform: "linux", binary: "/opt/custom/bwrap" });
  const restore = useSandbox("bwrap", custom);
  try {
    expect(sandboxOf("bwrap")).toBe(custom);
  } finally {
    restore();
  }
  expect(sandboxOf("bwrap")).not.toBe(custom);
  expect(sandboxOf("bwrap").name).toBe("bwrap");
});
