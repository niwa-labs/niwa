// `niwa mcp [--catalog auto|search|direct]` CLI flag and environment parsing.

import { expect, test } from "bun:test";
import { join } from "node:path";

import { MCP_USAGE, catalogModeOf } from "../src/mcp.ts";

const ENTRY = join(import.meta.dir, "..", "bin", "niwa.ts");

test("catalogModeOf resolves CLI flags, NIWA_MCP_CATALOG, and default auto", () => {
  expect(catalogModeOf([], {})).toBe("auto");
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "direct" })).toBe("direct");
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "search" })).toBe("search");
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "  " })).toBe("auto");

  expect(catalogModeOf(["--catalog", "direct"], { NIWA_MCP_CATALOG: "search" })).toBe("direct");
  expect(catalogModeOf(["--catalog=search"], { NIWA_MCP_CATALOG: "direct" })).toBe("search");
  expect(catalogModeOf(["--catalog", "auto"], {})).toBe("auto");

  expect(catalogModeOf(["--catalog", "bogus"], {})).toBeUndefined();
  expect(catalogModeOf(["--catalog=bogus"], {})).toBeUndefined();
  expect(catalogModeOf(["--catalog"], {})).toBeUndefined();
  expect(catalogModeOf(["--unknown"], {})).toBeUndefined();
  expect(catalogModeOf([], { NIWA_MCP_CATALOG: "invalid" })).toBeUndefined();
});

test("niwa mcp exits with code 2 and usage on invalid --catalog", () => {
  const bad = Bun.spawnSync(["bun", ENTRY, "mcp", "--catalog", "bogus"]);
  expect(bad.exitCode).toBe(2);
  expect(bad.stderr.toString().trim()).toBe(MCP_USAGE);

  const badEnv = Bun.spawnSync(["bun", ENTRY, "mcp"], {
    env: { ...process.env, NIWA_MCP_CATALOG: "bogus" },
  });
  expect(badEnv.exitCode).toBe(2);
  expect(badEnv.stderr.toString().trim()).toBe(MCP_USAGE);
});
