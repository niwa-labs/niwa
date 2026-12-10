// End-to-end verification of `session.overview` over real Host + MCP (progressive & direct) + CLI.

import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { TOKEN_ENV } from "@niwa-labs/core";
import type { Harness, HarnessModel, LifeEvent, SessionControl, SessionState, StartOptions, StartedSession } from "@niwa-labs/harness";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { createNiwa } from "@niwa-labs/host";
import { sandbox } from "@niwa-labs/sandbox";
import { sessions } from "@niwa-labs/sessions";
import { tempHome } from "@niwa-labs/testing";

import { jsonOf, mcpPair } from "./fixtures/mcp-pair.ts";

class SimpleControl implements SessionControl {
  constructor(private readonly name: string, readonly listModels?: () => Promise<readonly HarnessModel[]>) {}
  async start(options: StartOptions): Promise<StartedSession> {
    return { session: sessionId(harnessId(this.name), "s-1"), mode: options.mode };
  }
  async resume(): Promise<void> {}
  async send(): Promise<{ status: "started"; turn: number }> {
    return { status: "started", turn: 1 };
  }
  async state(): Promise<SessionState> {
    return "idle";
  }
  async *life(): AsyncIterable<LifeEvent> {}
}

test("session.overview is advertised in MCP instructions, ranked by tool_search, and callable via MCP tool_call and CLI", async () => {
  const home = await tempHome();
  const dir = join(home.path, "workspace");
  await mkdir(dir, { recursive: true });
  const workDir = await realpath(dir);

  const inst: Harness = {
    id: harnessId("demo-harness"),
    kind: harnessKind("demo"),
    machine: machineId("m-1"),
    home: "/tmp/demo",
    model: "demo-fast",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: false,
        structuredOutput: false,
        launch: { model: true, effort: ["low", "high"], modes: ["ask", "auto"] },
      },
    },
  };

  const niwa = createNiwa({ home: home.path });
  niwa.use(
    sessions({
      harnesses: [
        {
          instance: inst,
          control: new SimpleControl("demo-harness", async () => [
            { id: "demo-fast", provider: "demo", default: true },
            { id: "demo-smart", provider: "demo", reasoning: true },
          ]),
        },
      ],
      sandbox: sandbox({ adapter: "srt", profiles: { "demo-profile": { use: ["git"] } } }),
      box: { allow: ["project", "toolchains", "git"] },
    }),
  );
  await niwa.serve();

  // Progressive discovery mode (`catalog: "search"`): verify instructions, tool_search, and tool_call.
  const pair = await mcpPair(home.path, undefined, undefined, undefined, "search");
  const { client } = pair;

  try {
    expect(client.getInstructions()).toContain("session.overview");

    const search = jsonOf(
      await client.callTool({
        name: "tool_search",
        arguments: { query: "session overview harnesses models box" },
      }),
    ) as { tools: Array<{ action: string }> };
    expect(search.tools[0]?.action).toBe("session.overview");

    const overview = jsonOf(
      await client.callTool({
        name: "tool_call",
        arguments: { name: "session.overview", arguments: {} },
      }),
    ) as {
      harnesses: Array<{ name: string; models?: Array<{ id: string }>; modelsSource?: string }>;
      box: { profiles: { host?: string[] } };
      sessions: { running: number; idle: number };
    };
    expect(overview.harnesses).toHaveLength(1);
    expect(overview.harnesses[0]).toMatchObject({
      name: "demo-harness",
      modelsSource: "live",
      models: [
        { id: "demo-fast", provider: "demo", default: true },
        { id: "demo-smart", provider: "demo", reasoning: true },
      ],
    });
    expect(overview.box.profiles.host).toEqual(["demo-profile"]);
    expect(overview.sessions).toEqual({ running: 0, idle: 0 });

    // CLI invocation: `niwa --json session.overview`
    const { [TOKEN_ENV]: _ignored, ...env } = process.env;
    const child = Bun.spawn(
      [process.execPath, new URL("../bin/niwa.ts", import.meta.url).pathname, "--home", home.path, "--json", "session.overview"],
      { cwd: workDir, env, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, err).toBe(0);
    const cliOverview = JSON.parse(out) as typeof overview;
    expect(cliOverview.harnesses[0]?.name).toBe("demo-harness");
    expect(cliOverview.box.profiles.host).toEqual(["demo-profile"]);
  } finally {
    await pair.close();
    await niwa.close();
    await home.cleanup();
  }
}, 30_000);
