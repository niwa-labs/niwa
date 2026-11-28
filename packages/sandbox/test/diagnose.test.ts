// Why a boxed process was denied, and how to run its command again.
//
// What it proves:
//   1. explain tells a place the box grants, one it never granted (with the entry to add), one that
//      is closed to every box, and one that belongs to another installation
//   2. denialHints reads the paths out of the lines Seatbelt, nono, bash, zsh, coreutils and node
//      leave, and a sandbox started inside the box is its own kind of denial
//   3. a text with no denial in it has no hints, and the count is bounded
//   4. reproduce gives, for srt and nono, the argv, files and environment launch would use

import { afterAll, beforeAll, expect, test } from "bun:test";

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_HINTS, boxSpec, denialHints, explain, nono, reproduce, sandbox, shellLine, srt } from "@niwa-labs/sandbox";
import type { BoxView, Sandbox } from "@niwa-labs/sandbox";

let root = "";
const at = (...parts: string[]) => join(root, ...parts);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "niwa-diagnose-")));
  mkdirSync(at("work"), { recursive: true });
  mkdirSync(at("other-home"));
  mkdirSync(at("own-home"));
  mkdirSync(at("outside"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A box for the project, with the profile of its own installation and the places of another one closed. */
function plan(): BoxView {
  const host = sandbox();
  host.install("own", { read: [at("own-home")] });
  host.install("other", { read: [at("other-home")] });
  return host.plan({ cwd: at("work"), defaults: { allow: ["project"] }, owner: "own", network: false });
}

test("explain: granted, not granted with the entry to add, always closed, closed to another installation", () => {
  const box = plan();
  expect(explain(box, { path: at("work", "out.txt"), op: "write" })).toMatchObject({ verdict: "granted", owner: "project" });
  expect(explain(box, { path: at("own-home", "x"), op: "read" })).toMatchObject({ verdict: "granted", owner: "harness:own" });
  // A read-only grant does not let the process write.
  expect(explain(box, { path: at("own-home", "x"), op: "write" })).toMatchObject({ verdict: "not-granted" });

  const missing = explain(box, { path: at("outside", "a.txt"), op: "write" });
  expect(missing.verdict).toBe("not-granted");
  expect(missing.fix).toContain(`write:${at("outside", "a.txt")}`);
  expect(missing.fix).toContain("box.write@");

  const keys = explain(box, { path: "~/.ssh/id_ed25519", op: "read" });
  expect(keys).toMatchObject({ verdict: "always-closed", owner: "closed" });
  expect(keys.fix).toContain(`read:${join(realpathSync(homedir()), ".ssh", "id_ed25519")}`);

  expect(explain(box, { path: at("other-home", "token"), op: "read" })).toMatchObject({ verdict: "closed-other-install", owner: "other" });
});

test("explain: a relative path is read from the box's directory, a policy that reads everything grants a read, a host is checked in the plan", () => {
  const box = plan();
  expect(explain(box, { path: "notes.md", op: "write" }).verdict).toBe("granted");
  expect(explain(box, { path: at("outside", "r"), op: "read" }).verdict).toBe("not-granted");
  const open: BoxView = { ...box, policy: { write: [], devices: [], read: { except: [at("work")] }, net: [] } };
  expect(explain(open, { path: at("outside", "r"), op: "read" })).toMatchObject({ verdict: "granted", owner: "sandbox" });
  expect(explain(box, { path: "example.com", op: "net" })).toMatchObject({ verdict: "not-granted" });
  expect(explain(box, { path: "x", op: "nested-sandbox" })).toMatchObject({ op: "nested-sandbox", verdict: "not-granted" });
});

test("denialHints reads the paths out of what shells, coreutils and node say", () => {
  const box = plan();
  const out = at("outside", "out.txt");
  const lines: [string, { op: string; path?: string; verdict: string }][] = [
    [`bash: line 1: ${out}: Operation not permitted`, { op: "write", path: out, verdict: "not-granted" }],
    [`/bin/bash: line 3: ${at("work", "o.txt")}: Operation not permitted`, { op: "write", path: at("work", "o.txt"), verdict: "granted" }],
    [`zsh:1: operation not permitted: ${at("outside", "a")}`, { op: "write", path: at("outside", "a"), verdict: "not-granted" }],
    [`Error: EPERM: operation not permitted, open '${at("outside", "package.json")}'`, { op: "read", path: at("outside", "package.json"), verdict: "not-granted" }],
    [`Error: EPERM: operation not permitted, mkdir '${at("outside", "d")}'`, { op: "write", path: at("outside", "d"), verdict: "not-granted" }],
    [`Error: EPERM: operation not permitted, rename '${at("work", "a")}' -> '${at("outside", "b")}'`, { op: "write", path: at("outside", "b"), verdict: "not-granted" }],
    [`cp: cannot create regular file '${at("outside", "c")}': Operation not permitted`, { op: "write", path: at("outside", "c"), verdict: "not-granted" }],
    [`cat: ${at("other-home", "token")}: Operation not permitted`, { op: "read", path: at("other-home", "token"), verdict: "closed-other-install" }],
    [`PermissionError: [Errno 1] Operation not permitted: '${at("outside", "p")}'`, { op: "write", path: at("outside", "p"), verdict: "not-granted" }],
    [`bash: out.txt: Operation not permitted`, { op: "write", path: "out.txt", verdict: "granted" }],
    [`cat: /home/u/.ssh/id_rsa: Permission denied`, { op: "read", path: "/home/u/.ssh/id_rsa", verdict: "not-granted" }],
  ];
  for (const [line, want] of lines) {
    const hints = denialHints(box, `starting\n${line}\nexit 1`);
    expect(hints, line).toHaveLength(1);
    expect(hints[0], line).toMatchObject(want);
    expect(hints[0]?.evidence, line).toBe(line.trim());
  }
});

test("a sandbox started inside the box, and a program that cannot start", () => {
  const box = plan();
  const nested = denialHints(box, "sandbox-exec: sandbox_apply: Operation not permitted");
  expect(nested).toHaveLength(1);
  expect(nested[0]).toMatchObject({ op: "nested-sandbox", verdict: "not-granted" });
  expect(nested[0]?.path).toBeUndefined();
  expect(nested[0]?.fix).toContain("sandbox off");

  const spawned = denialHints(box, "Error: spawn EPERM\n    at ChildProcess.spawn (node:internal/child_process:421:11)");
  expect(spawned).toHaveLength(1);
  expect(spawned[0]).toMatchObject({ op: "exec", verdict: "not-granted" });
  expect(spawned[0]?.path).toBeUndefined();

  const named = denialHints(box, "Error: spawn /opt/odd/tool EPERM");
  expect(named[0]).toMatchObject({ op: "exec", path: "/opt/odd/tool" });
});

test("text with no denial has no hints; hints are one per place and bounded", () => {
  const box = plan();
  expect(denialHints(box, "")).toEqual([]);
  expect(denialHints(box, "TypeError: undefined is not a function\nENOENT: no such file or directory, open '/x'")).toEqual([]);
  const line = `bash: line 1: ${at("outside", "same")}: Operation not permitted`;
  expect(denialHints(box, `${line}\n${line}`)).toHaveLength(1);
  const many = Array.from({ length: 40 }, (_, index) => `bash: line 1: ${at("outside", `f${String(index)}`)}: Operation not permitted`).join("\n");
  expect(denialHints(box, many)).toHaveLength(MAX_HINTS);
  expect(denialHints(box, `${"x".repeat(5000)} Operation not permitted`)).toEqual([]);
});

const spec = boxSpec({ cwd: "/work", read: ["/work"], write: ["/work"], net: [], env: { HOME: "/home/u", SECRET: "s3 cret" } });

test("reproduce: srt's argv, settings file and environment", () => {
  const box = srt({ command: ["/opt/srt/bin/srt"], platform: "darwin" });
  const rep = reproduce(box, spec, ["/usr/bin/touch", "out.txt"], "/tmp/repro");
  expect(rep.argv.slice(0, 4)).toEqual(["/opt/srt/bin/srt", "--settings", "/tmp/repro/settings.json", "--"]);
  expect(rep.argv.slice(4, 7)).toEqual(["/bin/sh", "-c", expect.stringContaining("exec /usr/bin/env")]);
  expect(rep.argv.slice(-4)).toEqual(["niwa-box", "/work", "/usr/bin/touch", "out.txt"]);
  expect(rep.cwd).toBe("/tmp/repro");
  expect(rep.env).toMatchObject({ PATH: "/usr/bin:/bin", NIWA_BOX__HOME: "/home/u", NIWA_BOX__SECRET: "s3 cret" });
  expect(rep.files).toHaveLength(1);
  expect(rep.files[0]?.path).toBe("/tmp/repro/settings.json");
  expect(JSON.parse(rep.files[0]?.content ?? "{}")).toEqual(JSON.parse(JSON.stringify(box.manifest(spec).settings)));
  const line = shellLine(rep);
  expect(line.startsWith("cd /tmp/repro && env -i ")).toBe(true);
  expect(line).toContain("NIWA_BOX__SECRET='s3 cret'");
});

test("reproduce: nono's argv carries the profile and its grants", () => {
  const box = nono({ binary: "/opt/nono/bin/nono", platform: "darwin" });
  const rep = reproduce(box, spec, ["/usr/bin/touch", "out.txt"], "/tmp/repro");
  expect(rep.argv.slice(0, 4)).toEqual(["/opt/nono/bin/nono", "run", "--profile", "/tmp/repro/profile.json"]);
  const made = box.manifest(spec);
  expect(rep.argv.slice(4, 4 + made.flags.length)).toEqual(made.flags);
  expect(rep.argv[4 + made.flags.length]).toBe("--");
  expect(rep.argv.slice(-4)).toEqual(["niwa-box", "/work", "/usr/bin/touch", "out.txt"]);
  expect(rep.cwd).toBe("/usr/share");
  expect(rep.env["HOME"]).toBe(homedir());
  expect(JSON.parse(rep.files[0]?.content ?? "{}")).toEqual(JSON.parse(JSON.stringify(made.profile)));
});

test("reproduce: a sandbox that does not say how it wraps a command cannot be reproduced", () => {
  const plain: Sandbox = { name: "srt", class: "process", available: async () => true, manifest: (given) => ({ sandbox: "srt", cwd: given.cwd, env: given.env }), launch: async () => { throw new Error("no"); } };
  expect(() => reproduce(plain, spec, ["/bin/true"], "/tmp/x")).toThrow("cannot say how it wraps");
});
