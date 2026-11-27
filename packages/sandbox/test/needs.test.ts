// What a launch brings along: attributed needs the planner adds to the box.
//
// What it proves:
//   1. a need's paths, programs and hosts become places of the box with the need's origin, and take no rule
//   2. a need's place stays open though another installation's profile names it
//   3. a need's probes are expanded like a profile's
//   4. a need in a place the closed list keeps is refused, as any path is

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

test("a need's places, programs and hosts join the box under its origin, with no rule", () => {
  const plan = sandbox().plan({
    ...base(),
    needs: [{ origin: "mcp:srv", needs: { read: [at("client")], write: [at("scratch")], programs: ["srv"], net: ["api.example.com"] } }],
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

test("a place a need names is not closed by another installation's profile", () => {
  const host = sandbox();
  host.install("another", { write: [at("client")] });
  const without = host.plan({ ...base() });
  expect(without.closed.some((one) => one.path === at("client"))).toBe(true);
  const plan = host.plan({ ...base(), needs: [{ origin: "mcp:srv", needs: { read: [at("client")] } }] });
  expect(plan.closed.some((one) => one.path === at("client"))).toBe(false);
  expect(plan.paths).toContainEqual({ path: at("client"), mode: "read", from: "mcp:srv" });
});

test("a need's probes are expanded, and a need in a closed place is refused", () => {
  const plan = sandbox().plan({ ...base(), needs: [{ origin: "mcp:srv", needs: { probes: [nodeResolution(at("client"))] } }] });
  expect(plan.paths).toContainEqual({ path: at("client", "package.json"), mode: "read", from: "probe:mcp:srv" });

  const closed = sandbox({ closed: [at("client")] }).plan({ ...base(), needs: [{ origin: "mcp:srv", needs: { read: [at("client")] } }] });
  expect(closed.refusals.map((one) => one.code)).toContain("closed");
});

test("a host without needs plans as before", () => {
  expect(sandbox().plan({ ...base() }).paths.every((need) => !need.from.startsWith("mcp:"))).toBe(true);
});
