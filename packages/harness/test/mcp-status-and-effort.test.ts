import { describe, expect, test } from "bun:test";

import {
  ADMITTED,
  CapabilityExceeded,
  LifeEventSchema,
  McpServerStatusSchema,
  NO_INSERT,
  NO_READING,
  UNSUPPORTED,
  admitInstance,
  defineHarnessKind,
  harnessId,
  harnessKind,
  machineId,
} from "../src/index.ts";
import type { KindCapabilities, SessionControl, SideCapabilities } from "../src/index.ts";

const CAPS: KindCapabilities = {
  reading: NO_READING,
  control: {
    start: ADMITTED,
    resume: ADMITTED,
    send: ADMITTED,
    interrupt: ADMITTED,
    ask: UNSUPPORTED,
    structuredOutput: UNSUPPORTED,
    launch: { model: ADMITTED, effort: ["low", "medium", "high"], modes: ["auto", "full"] },
    tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
  },
  insert: NO_INSERT,
};

const SIDES: SideCapabilities = {
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: false,
    structuredOutput: false,
    launch: { model: true, effort: ["low", "medium", "high"], modes: ["auto", "full"] },
    tools: { niwaOnly: false, allow: false },
  },
};

const stubControl = {} as SessionControl;

const demoKind = defineHarnessKind({
  name: "demo-effort",
  capabilities: CAPS,
  implements: ["control"],
  sides: SIDES,
  home: () => "/tmp/demo-effort",
  profile: { status: "admitted", of: () => ({}) },
  bind: () => ({ control: stubControl }),
});

describe("InstanceOptions.effort and McpServerStatus contracts", () => {
  test("defineHarnessKind.bind stores valid effort and refuses undeclared effort", () => {
    const bound = demoKind.bind({ id: "demo-high", model: "m1", effort: "high" });
    expect(bound.instance.effort).toBe("high");
    expect(bound.instance.model).toBe("m1");

    expect(() => demoKind.bind({ id: "demo-bad", effort: "max" })).toThrow(CapabilityExceeded);
    expect(() =>
      demoKind.bind({
        id: "demo-narrowed",
        effort: "high",
        sides: {
          control: {
            ...SIDES.control!,
            launch: { model: true, effort: ["low"], modes: ["auto"] },
          },
        },
      }),
    ).toThrow(CapabilityExceeded);
  });

  test("admitInstance enforces declared and claimed effort levels", () => {
    expect(() =>
      admitInstance(
        {
          id: harnessId("demo-ok"),
          kind: harnessKind("demo-effort"),
          machine: machineId("local"),
          home: "/tmp/demo-effort",
          effort: "medium",
          sides: SIDES,
        },
        demoKind,
      ),
    ).not.toThrow();

    expect(() =>
      admitInstance(
        {
          id: harnessId("demo-bad"),
          kind: harnessKind("demo-effort"),
          machine: machineId("local"),
          home: "/tmp/demo-effort",
          effort: "xhigh",
          sides: SIDES,
        },
        demoKind,
      ),
    ).toThrow(CapabilityExceeded);
  });

  test("LifeEventSchema and McpServerStatusSchema parse all MCP server states", () => {
    const failed = LifeEventSchema.parse({
      kind: "mcp-status",
      at: 1000,
      server: "niwa",
      status: "failed",
      error: "EACCES: permission denied",
      reason: "process_crash",
      source: "custom",
    });
    expect(failed.kind).toBe("mcp-status");
    if (failed.kind === "mcp-status") {
      expect(failed.server).toBe("niwa");
      expect(failed.status).toBe("failed");
      expect(failed.error).toBe("EACCES: permission denied");
    }

    const connected = McpServerStatusSchema.parse({
      server: "niwa",
      status: "connected",
      toolCount: 14,
      source: "sdk",
    });
    expect(connected.toolCount).toBe(14);
  });
});
