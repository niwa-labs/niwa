/**
 * mcp.ts — `niwa mcp [--catalog auto|search|direct]`: the MCP server of a running host, over stdio.
 *
 * stdout is the transport: logs go to stderr.
 *
 * NIWA_VISIBLE names the actions the session may see, as a comma-separated list of action
 * names. Without it the session sees every public action; with it the session sees only those, and
 * the observation tools only when they are named too.
 *
 * NIWA_MCP_CATALOG selects the catalog mode (`auto`, `search`, or `direct`) when `--catalog` is
 * not passed on the command line (default: `auto`).
 *
 * NIWA_SESSION_MARK is the mark niwa gave the server when it started the session: it names the
 * session the server serves, so the tool that answers a question shows the exact schema of the
 * questions that session is asked.
 */

import { tokenOf } from "@niwa-labs/client";
import { serveMcp } from "@niwa-labs/mcp";
import type { McpCatalogMode } from "@niwa-labs/mcp";

const CATALOG_MODES = new Set<McpCatalogMode>(["auto", "search", "direct"]);

/** Usage message printed on invalid `niwa mcp` flags. */
export const MCP_USAGE = "usage: niwa mcp [--catalog auto|search|direct]";

/** Parse the catalog mode from `niwa mcp` arguments and environment; undefined when invalid. */
export function catalogModeOf(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): McpCatalogMode | undefined {
  let raw: string | undefined;
  if (args.length === 0) {
    const fromEnv = env["NIWA_MCP_CATALOG"]?.trim();
    raw = fromEnv === undefined || fromEnv === "" ? "auto" : fromEnv;
  } else if (args.length === 2 && args[0] === "--catalog") {
    raw = args[1]?.trim();
  } else if (args.length === 1 && args[0]?.startsWith("--catalog=")) {
    raw = args[0].slice("--catalog=".length).trim();
  } else {
    return undefined;
  }
  return raw !== undefined && CATALOG_MODES.has(raw as McpCatalogMode) ? (raw as McpCatalogMode) : undefined;
}

/** Serve MCP on stdio until the client goes away or the process is told to stop. */
export async function runMcp(
  home: string,
  env: Record<string, string | undefined>,
  catalog?: McpCatalogMode,
): Promise<void> {
  const mode = catalog ?? catalogModeOf([], env);
  if (mode === undefined) throw new Error(MCP_USAGE);
  const visible = env["NIWA_VISIBLE"]?.split(",").map((name) => name.trim()).filter((name) => name !== "");
  const mark = env["NIWA_SESSION_MARK"]?.trim() || undefined;
  const token = () => tokenOf(home, env);
  const mcp = await serveMcp({
    home,
    catalog: mode,
    visible,
    ...(mark === undefined ? {} : { mark }),
    token,
  });
  mcp.server.onclose = ((previous) => () => {
    previous?.();
    process.exit(0);
  })(mcp.server.onclose);

  process.on("SIGTERM", () => {
    void mcp.close().finally(() => process.exit(0));
  });
}
