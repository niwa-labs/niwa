#!/usr/bin/env bun
/**
 * generate.ts — generate a Claude Desktop `.mcpb` manifest (`niwa mcp --profile gui`).
 *
 * Usage:
 *   bun integrations/mcpb/generate.ts [--home <niwa-home>] [--out <file>]
 */

import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface McpbOptions {
  readonly home?: string;
  readonly version?: string;
}

export function generateMcpbManifest(opts: McpbOptions = {}): Record<string, unknown> {
  const args = opts.home ? ["--home", opts.home, "mcp", "--profile", "gui"] : ["mcp", "--profile", "gui"];
  return {
    manifest_version: "0.3",
    name: "niwa",
    icon: "niwa.svg",
    display_name: "Niwa",
    version: opts.version ?? "0.8.0",
    description: "Connect Claude Desktop to your local Niwa agent host with strictly read-only visual briefs.",
    author: {
      name: "Niwa Labs",
      url: "https://niwa.sh",
    },
    license: "MIT",
    server: {
      type: "binary",
      entry_point: "niwa",
      mcp_config: {
        command: "niwa",
        args,
        env: {
          NIWA_MCP_PROFILE: "gui",
        },
      },
    },
    compatibility: {
      claude_desktop: ">=0.10.0",
      platforms: ["darwin", "linux", "win32"],
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let home: string | undefined;
  let out: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--home") home = args[++i];
    else if (arg.startsWith("--home=")) home = arg.slice("--home=".length);
    else if (arg === "--out") out = args[++i];
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length);
  }
  const json = `${JSON.stringify(generateMcpbManifest({ home }), null, 2)}\n`;
  if (out !== undefined) {
    const target = resolve(process.cwd(), out);
    mkdirSync(dirname(target), { recursive: true });
    const icon = resolve(dirname(target), "niwa.svg");
    const svg = readFileSync(resolve(import.meta.dir, "niwa.svg"), "utf8");
    if (icon === target || (existsSync(icon) && readFileSync(icon, "utf8") !== svg)) throw Error("Icon file conflict");
    if (!existsSync(icon)) writeFileSync(icon, svg, { flag: "wx" });
    writeFileSync(target, json, "utf8");
    console.log(target);
  } else {
    process.stdout.write(json);
  }
}
