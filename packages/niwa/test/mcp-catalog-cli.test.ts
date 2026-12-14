// `niwa mcp [--catalog auto|search|direct] [--profile text|gui|codex|all]` flag & env parsing.

import { expect, test } from "bun:test";
import { join } from "node:path";

import { MCP_USAGE, catalogModeOf, parseMcpFlags } from "../src/mcp.ts";

const ENTRY = join(import.meta.dir, "..", "bin", "niwa.ts");

test("catalogModeOf and parseMcpFlags resolve CLI flags, env vars, and defaults", () => {
  expect(catalogModeOf([], {})).toBe("auto");
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "direct" })).toBe("direct");
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "search" })).toBe("search");
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "  " })).toBe("auto");

  expect(catalogModeOf(["--catalog", "direct"], { NIWA_MCP_CATALOG: "search" })).toBe("direct");
  expect(catalogModeOf(["--catalog=search"], { NIWA_MCP_CATALOG: "direct" })).toBe("search");
  expect(catalogModeOf(["--catalog", "auto"], {})).toBe("auto");

  expect(parseMcpFlags([], {})).toEqual({ catalog: "auto", profile: "text" });
  expect(parseMcpFlags([], { NIWA_MCP_PROFILE: "gui" })).toEqual({ catalog: "auto", profile: "gui" });
  expect(parseMcpFlags(["--profile", "codex"], {})).toEqual({ catalog: "auto", profile: "codex" });
  expect(parseMcpFlags(["--catalog=search", "--profile=all"], {})).toEqual({ catalog: "search", profile: "all" });

  expect(catalogModeOf(["--catalog", "bogus"], {})).toBeUndefined();
  expect(catalogModeOf(["--catalog=bogus"], {})).toBeUndefined();
  expect(catalogModeOf(["--catalog"], {})).toBeUndefined();
  expect(catalogModeOf(["--unknown"], {})).toBeUndefined();
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "invalid" })).toBeUndefined();
  expect(parseMcpFlags(["--profile", "bogus"], {})).toBeUndefined();
  expect(parseMcpFlags([], { NIWA_MCP_PROFILE: "bogus" })).toBeUndefined();
});

test("niwa mcp exits with code 2 and usage on invalid --catalog or --profile", () => {
  const bad = Bun.spawnSync(["bun", ENTRY, "mcp", "--catalog", "bogus"]);
  expect(bad.exitCode).toBe(2);
  expect(bad.stderr.toString().trim()).toBe(MCP_USAGE);

  const badEnv = Bun.spawnSync(["bun", ENTRY, "mcp"], {
    env: { ...process.env, NIWA_MCP_CATALOG: "bogus" },
  });
  expect(badEnv.exitCode).toBe(2);
  expect(badEnv.stderr.toString().trim()).toBe(MCP_USAGE);

  const badProfile = Bun.spawnSync(["bun", ENTRY, "mcp", "--profile", "bogus"]);
  expect(badProfile.exitCode).toBe(2);
  expect(badProfile.stderr.toString().trim()).toBe(MCP_USAGE);
});
