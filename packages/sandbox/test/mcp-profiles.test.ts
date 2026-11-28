// What a launch brings along: profiles (inline or by name) the planner adds to the box, by origin.
//
// What it proves:
//   1. an inline profile's paths, programs and hosts become places of the box with its origin, and take no rule
//   2. its place stays open though another installation's profile names it
//   3. its probes are expanded like a profile's
//   4. a place in the closed list is refused, as any path is
//   5. a profile named by a string is taken, with the origin chain, and an unknown name is refused

import { afterAll, beforeAll, expect, test } from "bun:test";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeResolution, sandbox } from "@niwa-labs/sandbox";

let root = "";
let savedPath: string | undefined;
const at = (...parts: string[]) => join(root, ...parts);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "niwa-needs-")));
  const pkg = join(root, "lib", "node_modules", "@acme", "srv");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "bin", "srv.js"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(at("bin"));
  symlinkSync(join(pkg, "bin", "srv.js"), at("bin", "srv"));
  savedPath = process.env["PATH"];
  process.env["PATH"] = at("bin");
  mkdirSync(at("work"));
  mkdirSync(at("client"));
  mkdirSync(at("other-home"));
  writeFileSync(at("client", "package.json"), "{}");
});

afterAll(() => {
  process.env["PATH"] = savedPath;
  rmSync(root, { recursive: true, force: true });
});

const base = () => ({ cwd: at("work"), defaults: { allow: [] }, network: true }) as const;

test("an inline profile's places, programs and hosts join the box under its origin, with no rule", () => {
  const plan = sandbox().plan({
    ...base(),
    profiles: [{ origin: "mcp:srv", profile: ({ bin }) => ({ read: [at("client"), ...bin("srv")], write: [at("scratch")], net: ["api.example.com"] }) }],
  });
  expect(plan.paths).toContainEqual({ path: at("client"), mode: "read", from: "mcp:srv" });
  expect(plan.paths).toContainEqual({ path: at("scratch"), mode: "write", from: "mcp:srv" });
  expect(plan.paths.filter((need) => need.from === "mcp:srv").map((need) => need.path)).toEqual(
    expect.arrayContaining([at("bin", "srv"), join(at("lib"), "node_modules", "@acme", "srv")]),
  );
  expect(plan.net).toContainEqual({ host: "api.example.com", from: "mcp:srv" });
  expect(plan.rules).toEqual([]);
  expect(plan.refusals).toEqual([]);
});

test("a place a server's profile names is not closed by another installation's profile", () => {
  const host = sandbox();
  host.install("another", { write: [at("client")] });
  const without = host.plan({ ...base() });
  expect(without.closed.some((one) => one.path === at("client"))).toBe(true);
  const plan = host.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { read: [at("client")] } }] });
  expect(plan.closed.some((one) => one.path === at("client"))).toBe(false);
  expect(plan.paths).toContainEqual({ path: at("client"), mode: "read", from: "mcp:srv" });
});

test("a server's probes are expanded, and its place in a closed one is refused", () => {
  const plan = sandbox().plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { probes: [nodeResolution(at("client"))] } }] });
  expect(plan.paths).toContainEqual({ path: at("client", "package.json"), mode: "read", from: "probe:mcp:srv" });

  const closed = sandbox({ closed: [at("client")] }).plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { read: [at("client")] } }] });
  expect(closed.refusals.map((one) => one.code)).toContain("closed");
});

test("a server names a profile: it is taken whole under the server's origin, with no rule, and what it writes stays open to the server only", () => {
  const host = sandbox({ profiles: { cache: { write: [at("scratch")] } } });
  const plan = host.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: "cache" }] });
  expect(plan.paths).toContainEqual({ path: at("scratch"), mode: "write", from: "mcp:srv › cache" });
  expect(plan.rules).toEqual([]);
  expect(plan.closed.some((one) => one.path === at("scratch"))).toBe(false);
  expect(host.plan({ ...base() }).closed).toContainEqual({ path: at("scratch"), from: "profile:cache" });
});

test("a server's inline profile uses profiles, and an unknown name is refused naming the chain", () => {
  const host = sandbox({ profiles: { cache: { write: [at("scratch")] } } });
  const plan = host.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: { use: ["cache"], read: [at("client")] } }] });
  expect(plan.paths).toContainEqual({ path: at("scratch"), mode: "write", from: "mcp:srv › cache" });
  expect(plan.paths).toContainEqual({ path: at("client"), mode: "read", from: "mcp:srv" });
  const bad = host.plan({ ...base(), profiles: [{ origin: "mcp:srv", profile: "nowhere" }] });
  expect(bad.refusals.map((one) => one.code)).toEqual(["unknown-profile"]);
  expect(bad.refusals[0]?.message).toContain("mcp:srv uses nowhere");
});

test("a host without server profiles plans as before", () => {
  expect(sandbox().plan({ ...base() }).paths.every((need) => !need.from.startsWith("mcp:"))).toBe(true);
});
