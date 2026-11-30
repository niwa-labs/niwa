import { describe, expect, test } from "bun:test";

import { notificationAction } from "../src/dispatch.ts";

describe("ZCode process/mcpTelemetry dispatch", () => {
  test("maps process/mcpTelemetry into mcp-telemetry action for crash and session_startup events", () => {
    const crash = notificationAction({
      method: "process/mcpTelemetry",
      params: {
        kind: "process_crash",
        arch: "arm64",
        platform: "darwin",
        occurredAt: 1795131917500,
        mcpId: "custom:abcdef012345",
        mcpInstanceId: "inst-1",
        mcpIsolation: "workspace",
        mcpSource: "custom",
        affectedSessionCount: 1,
        exitCode: 137,
        signal: "SIGKILL",
        uptimeMs: 420,
      },
    });
    expect(crash.do).toBe("mcp-telemetry");
    if (crash.do === "mcp-telemetry") {
      expect(crash.telemetry.kind).toBe("process_crash");
    }

    const startup = notificationAction({
      method: "process/mcpTelemetry",
      params: {
        kind: "session_startup",
        arch: "arm64",
        platform: "darwin",
        occurredAt: 1795131917281,
        configuredCount: 6,
        connectedCount: 4,
        failedCount: 2,
        processCount: 4,
        sessionId: "sess-1",
      },
    });
    expect(startup.do).toBe("mcp-telemetry");
  });
});
