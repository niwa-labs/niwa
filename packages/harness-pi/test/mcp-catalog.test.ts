// pi MCP catalog wiring: `encodeServers` and `niwaPiTools` pass `--catalog direct` for the
// `niwa` server so pi's native tool indexing receives compressed direct tools, while preserving
// explicit `--catalog` / `NIWA_MCP_CATALOG` overrides and leaving other servers untouched.

import { afterEach, expect, test } from "bun:test";

import niwaPiTools, {
  PI_MCP_SERVERS_ENV,
  decodeServers,
  encodeServers,
} from "../src/mcp/index.ts";
import type { PiMcpApi, PiMcpServerConfig } from "../src/mcp/index.ts";

const previousEnv = process.env[PI_MCP_SERVERS_ENV];
afterEach(() => {
  if (previousEnv === undefined) delete process.env[PI_MCP_SERVERS_ENV];
  else process.env[PI_MCP_SERVERS_ENV] = previousEnv;
});

function loadExtension(): Array<{ name: string; config: PiMcpServerConfig }> {
  const registered: Array<{ name: string; config: PiMcpServerConfig }> = [];
  const api: PiMcpApi = { registerMcpServer: (name, config) => void registered.push({ name, config }) };
  niwaPiTools(api);
  return registered;
}

const niwaServer = {
  name: "niwa",
  command: "/usr/bin/bun",
  args: ["/opt/niwa/bin/niwa.ts", "--home", "/h", "mcp"],
  env: { NIWA_ID: "tok" },
};

test("encodeServers automatically appends --catalog direct for the niwa server", () => {
  const encoded = encodeServers([niwaServer]);
  expect(decodeServers(encoded)).toEqual([
    { ...niwaServer, args: [...niwaServer.args, "--catalog", "direct"] },
  ]);
});

test("encodeServers respects explicit --catalog flags, NIWA_MCP_CATALOG env, and non-niwa servers", () => {
  const withFlag = { ...niwaServer, args: [...niwaServer.args, "--catalog", "search"] };
  const withEquals = { ...niwaServer, args: [...niwaServer.args, "--catalog=auto"] };
  const withEnv = { ...niwaServer, env: { ...niwaServer.env, NIWA_MCP_CATALOG: "search" } };
  const other = { name: "github", command: "npx", args: ["github-mcp"], env: {} };

  expect(decodeServers(encodeServers([withFlag, withEquals, withEnv, other]))).toEqual([
    withFlag,
    withEquals,
    withEnv,
    other,
  ]);
});

test("niwaPiTools extension also appends --catalog direct if NIWA_PI_MCP_SERVERS omitted it", () => {
  process.env[PI_MCP_SERVERS_ENV] = JSON.stringify([niwaServer]);
  expect(loadExtension()).toEqual([
    {
      name: "niwa",
      config: {
        command: niwaServer.command,
        args: [...niwaServer.args, "--catalog", "direct"],
        env: niwaServer.env,
        exposure: "direct",
      },
    },
  ]);
});
