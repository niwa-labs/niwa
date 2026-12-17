/**
 * mcp.ts — `niwa mcp [--catalog auto|search|direct] [--profile text|gui|codex|all] [--allow-blocking]`:
 * the MCP server of a running host, over stdio.
 *
 * stdout is the transport: logs go to stderr.
 *
 * NIWA_VISIBLE names the actions the session may see, as a comma-separated list of action
 * names. Without it the session sees every public non-blocking action; with it the session sees
 * only those explicitly named actions, and the observation tools only when they are named too.
 *
 * NIWA_MCP_CATALOG selects the catalog mode (`auto`, `search`, or `direct`) when `--catalog` is
 * not passed on the command line (default: `auto`).
 *
 * NIWA_MCP_PROFILE selects the surface profile (`text`, `gui`, `codex`, or `all`) when `--profile`
 * is not passed on the command line (default: `text`).
 *
 * NIWA_MCP_ALLOW_BLOCKING exposes blocking / long-wait actions on MCP when `--allow-blocking` /
 * `--no-allow-blocking` is not passed on the command line (default: off; prefer CLI `niwa wait`).
 *
 * NIWA_SESSION_MARK is the mark niwa gave the server when it started the session: it names the
 * session the server serves, so the tool that answers a question shows the exact schema of the
 * questions that session is asked.
 */

import { tokenOf } from "@niwa-labs/client";
import { MCP_TURN_FENCE_ENV } from "@niwa-labs/core";
import { MCP_ALLOW_BLOCKING_ENV, serveMcp } from "@niwa-labs/mcp";
import type { McpCatalogMode, McpProfile } from "@niwa-labs/mcp";

const CATALOG_MODES = new Set<McpCatalogMode>(["auto", "search", "direct"]);
const MCP_PROFILES = new Set<McpProfile>(["text", "gui", "codex", "all"]);

/** Usage message printed on invalid `niwa mcp` flags. */
export const MCP_USAGE =
  "usage: niwa mcp [--catalog auto|search|direct] [--profile text|gui|codex|all] [--allow-blocking]";

export interface ParsedMcpFlags {
  readonly catalog: McpCatalogMode;
  readonly profile: McpProfile;
  readonly allowBlocking: boolean;
}

function parseBooleanSetting(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  return undefined;
}

/** Parse `--catalog`, `--profile`, and `--allow-blocking` from `niwa mcp` args and env; undefined when invalid. */
export function parseMcpFlags(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): ParsedMcpFlags | undefined {
  let rawCatalog: string | undefined;
  let rawProfile: string | undefined;
  let allowBlocking: boolean | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--catalog") {
      if (rawCatalog !== undefined || i + 1 >= args.length) return undefined;
      rawCatalog = args[++i]?.trim();
    } else if (arg?.startsWith("--catalog=")) {
      if (rawCatalog !== undefined) return undefined;
      rawCatalog = arg.slice("--catalog=".length).trim();
    } else if (arg === "--profile") {
      if (rawProfile !== undefined || i + 1 >= args.length) return undefined;
      rawProfile = args[++i]?.trim();
    } else if (arg?.startsWith("--profile=")) {
      if (rawProfile !== undefined) return undefined;
      rawProfile = arg.slice("--profile=".length).trim();
    } else if (arg === "--allow-blocking") {
      if (allowBlocking !== undefined) return undefined;
      allowBlocking = true;
    } else if (arg === "--no-allow-blocking") {
      if (allowBlocking !== undefined) return undefined;
      allowBlocking = false;
    } else if (arg?.startsWith("--allow-blocking=")) {
      if (allowBlocking !== undefined) return undefined;
      const parsed = parseBooleanSetting(arg.slice("--allow-blocking=".length));
      if (parsed === undefined) return undefined;
      allowBlocking = parsed;
    } else {
      return undefined;
    }
  }

  if (rawCatalog === undefined) {
    const fromEnv = env["NIWA_MCP_CATALOG"]?.trim();
    rawCatalog = fromEnv === undefined || fromEnv === "" ? "auto" : fromEnv;
  }
  if (rawProfile === undefined) {
    const fromEnv = env["NIWA_MCP_PROFILE"]?.trim();
    rawProfile = fromEnv === undefined || fromEnv === "" ? "text" : fromEnv;
  }
  if (allowBlocking === undefined) {
    const fromEnv = env[MCP_ALLOW_BLOCKING_ENV]?.trim();
    if (fromEnv === undefined || fromEnv === "") {
      allowBlocking = false;
    } else {
      const parsed = parseBooleanSetting(fromEnv);
      if (parsed === undefined) return undefined;
      allowBlocking = parsed;
    }
  }

  if (!CATALOG_MODES.has(rawCatalog as McpCatalogMode)) return undefined;
  if (!MCP_PROFILES.has(rawProfile as McpProfile)) return undefined;
  return { catalog: rawCatalog as McpCatalogMode, profile: rawProfile as McpProfile, allowBlocking };
}

/** Serve MCP on stdio until the client goes away or the process is told to stop. */
export async function runMcp(
  home: string,
  env: Record<string, string | undefined>,
  catalog?: McpCatalogMode,
  profile?: McpProfile,
  allowBlocking?: boolean,
): Promise<void> {
  const defaults = parseMcpFlags([], env);
  const mode = catalog ?? defaults?.catalog;
  const resolvedProfile = profile ?? defaults?.profile;
  const resolvedAllowBlocking = allowBlocking ?? defaults?.allowBlocking;
  if (mode === undefined || resolvedProfile === undefined || resolvedAllowBlocking === undefined) {
    throw new Error(MCP_USAGE);
  }
  const visible = env["NIWA_VISIBLE"]?.split(",").map((name) => name.trim()).filter((name) => name !== "");
  const mark = env["NIWA_SESSION_MARK"]?.trim() || undefined;
  const token = () => tokenOf(home, env);
  const mcp = await serveMcp({
    home,
    catalog: mode,
    profile: resolvedProfile,
    allowBlocking: resolvedAllowBlocking,
    visible,
    ...(mark === undefined ? {} : { mark }),
    token,
    mcpTurnFence: env[MCP_TURN_FENCE_ENV] === "1",
  });
  mcp.server.onclose = ((previous) => () => {
    previous?.();
    process.exit(0);
  })(mcp.server.onclose);

  process.on("SIGTERM", () => {
    void mcp.close().finally(() => process.exit(0));
  });
}
