// Verifies that general CLI flag dispatch (`niwa <action> --field value`) and single-action help
// use targeted `describe({ action, parts: ["input"] })` instead of fetching the full host catalog,
// and fall back to full `describe()` only when the action is missing (for suggestions) or on `help`.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { helpAt, run, runWithApi } from "@niwa-labs/cli";
import type { NiwaApi } from "@niwa-labs/client";
import { action, actionName } from "@niwa-labs/core";
import type { DescribeOptions, Description, PartialDescription, PluginName } from "@niwa-labs/core";
import { createNiwa, ownerTokenOf, plugin, tempHome } from "@niwa-labs/testing";

function spyApi(full: Description, onCall?: (name: string, input: unknown) => unknown): {
  api: NiwaApi;
  describeCalls: Array<DescribeOptions | undefined>;
  actionCalls: Array<{ name: string; input: unknown }>;
} {
  const describeCalls: Array<DescribeOptions | undefined> = [];
  const actionCalls: Array<{ name: string; input: unknown }> = [];

  const describeImpl = async (opts?: DescribeOptions): Promise<Description | PartialDescription> => {
    describeCalls.push(opts);
    if (opts === undefined) return full;
    const actions = full.actions
      .filter((entry) => (opts.action === undefined ? true : entry.name === opts.action))
      .filter((entry) => (opts.plugin === undefined ? true : entry.plugin === opts.plugin))
      .map((entry) => {
        if (opts.parts === undefined) return entry;
        const { input, output, ...meta } = entry;
        return {
          ...meta,
          ...(opts.parts.includes("input") ? { input } : {}),
          ...(opts.parts.includes("output") ? { output } : {}),
        };
      });
    const types = opts.parts === undefined || opts.parts.includes("records") ? full.types : [];
    return {
      actions,
      types,
      ...(full.plugins === undefined ? {} : { plugins: full.plugins }),
    };
  };

  const api = {
    describe: describeImpl as NiwaApi["describe"],
    async call(target: unknown, input: unknown) {
      const name = typeof target === "string" ? target : String((target as { name: string }).name);
      actionCalls.push({ name, input });
      return onCall ? onCall(name, input) : { ok: true, input };
    },
    async close() {},
  } as unknown as NiwaApi;

  return { api, describeCalls, actionCalls };
}

const CATALOG: Description = {
  actions: [
    {
      name: actionName("demo.echo"),
      description: "Echo text and count.",
      recovery: "repeat",
      effect: "read",
      plugin: "demo" as PluginName,
      input: {
        type: "object",
        properties: {
          text: { type: "string", description: "Message text" },
          count: { type: "integer", description: "Repeat count" },
        },
        required: ["text"],
      },
      output: { type: "object", properties: { echoed: { type: "string" } } },
    },
    {
      name: actionName("demo.other"),
      description: "Another action.",
      recovery: "repeat",
      effect: "write",
      plugin: "demo" as PluginName,
      input: { type: "object", properties: {} },
      output: { type: "object", properties: {} },
    },
  ],
  types: [],
};

describe("targeted describe in @niwa-labs/cli", () => {
  test("general flag dispatch fetches only the single action's input schema", async () => {
    const { api, describeCalls, actionCalls } = spyApi(CATALOG, (_name, input) => ({ echoed: input }));
    const res = await runWithApi(
      api,
      { home: "/tmp/unused", command: "demo.echo", args: ["--text", "hi", "--count", "3"], json: true },
      () => {},
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.output)).toEqual({ echoed: { text: "hi", count: 3 } });
    expect(describeCalls).toEqual([{ action: "demo.echo", parts: ["input"] }]);
    expect(actionCalls).toEqual([{ name: "demo.echo", input: { text: "hi", count: 3 } }]);
  });

  test("per-action --help fetches only the single action's input schema", async () => {
    const { api, describeCalls, actionCalls } = spyApi(CATALOG);
    const res = await runWithApi(
      api,
      { home: "/tmp/unused", command: "demo.echo", args: ["--help"], json: false },
      () => {},
    );
    expect(res.code).toBe(0);
    expect(res.output).toContain("usage: niwa demo.echo [options]");
    expect(res.output).toContain("--text <string>");
    expect(res.output).toContain("--count <integer>");
    expect(describeCalls).toEqual([{ action: "demo.echo", parts: ["input"] }]);
    expect(actionCalls).toEqual([]);
  });

  test("unknown action falls back to full describe() and suggests close matches", async () => {
    const { api, describeCalls } = spyApi(CATALOG);
    const typo = await runWithApi(
      api,
      { home: "/tmp/unused", command: "demo.eco", args: [], json: false },
      () => {},
    );
    expect(typo.code).toBe(1);
    expect(typo.output).toContain('there is no action "demo.eco"');
    expect(typo.output).toContain('Did you mean "demo.echo"?');
    expect(describeCalls).toEqual([{ action: "demo.eco", parts: ["input"] }, undefined]);

    const { api: api2, describeCalls: describeCalls2 } = spyApi(CATALOG);
    const unrelated = await runWithApi(
      api2,
      { home: "/tmp/unused", command: "completely.unknown.xyz", args: [], json: false },
      () => {},
    );
    expect(unrelated.code).toBe(1);
    expect(unrelated.output).toContain('there is no action "completely.unknown.xyz"');
    expect(unrelated.output).not.toContain("Did you mean");
    expect(describeCalls2).toEqual([{ action: "completely.unknown.xyz", parts: ["input"] }, undefined]);
  });

  test("falls back cleanly to full describe() when an older host rejects filtered describe", async () => {
    const seen: Array<DescribeOptions | undefined> = [];
    const oldHostApi = {
      async describe(opts?: DescribeOptions) {
        seen.push(opts);
        if (opts !== undefined) throw new Error("unrecognized key: action");
        return CATALOG;
      },
      async call(_target: unknown, input: unknown) {
        return { echoed: input };
      },
      async close() {},
    } as unknown as NiwaApi;

    const res = await runWithApi(
      oldHostApi,
      { home: "/tmp/unused", command: "demo.echo", args: ["--text", "compat"], json: true },
      () => {},
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.output)).toEqual({ echoed: { text: "compat" } });
    expect(seen).toEqual([{ action: "demo.echo", parts: ["input"] }, undefined]);
  });

  test("end-to-end run() and helpAt() work against a real host with targeted describe", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path });
    host.use(
      plugin("echo", (api) => {
        api.action(
          action("echo.say", {
            description: "Say something back.",
            input: z.object({ text: z.string(), loud: z.boolean().optional() }),
            output: z.object({ said: z.string() }),
            recovery: "repeat",
            effect: "read",
            run: (input) => ({ said: input.loud ? input.text.toUpperCase() : input.text }),
          }),
        );
      }),
    );
    await host.serve();
    try {
      const token = ownerTokenOf(home.path);
      const called = await run(
        { home: home.path, token, command: "echo.say", args: ["--text", "hello", "--loud"], json: true },
        () => {},
      );
      expect(called.code).toBe(0);
      expect(JSON.parse(called.output)).toEqual({ said: "HELLO" });

      const helped = await helpAt(home.path, ["echo.say"], token);
      expect(helped.code).toBe(0);
      expect(helped.output).toContain("usage: niwa echo.say [options]");
      expect(helped.output).toContain("--loud [boolean]");

      const statusHelp = await helpAt(home.path, ["status"], token);
      expect(statusHelp.code).toBe(0);
      expect(statusHelp.output).toContain("usage: niwa status [options]");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("packages/cli/src/status.ts has zero runtime dependencies", () => {
    const statusPath = fileURLToPath(new URL("../src/status.ts", import.meta.url));
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const imports = transpiler.scanImports(readFileSync(statusPath, "utf8"));
    expect(imports).toEqual([]);
  });
});
