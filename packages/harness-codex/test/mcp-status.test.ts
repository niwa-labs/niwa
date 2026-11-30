import { describe, expect, test } from "bun:test";

import { incomingOf } from "../src/incoming.ts";

describe("Codex MCP server startup status interpretation", () => {
  test("maps starting, ready, failed, reauthenticationRequired, and cancelled into mcp-status", () => {
    const starting = incomingOf({
      method: "mcpServer/startupStatus/updated",
      params: { threadId: "t1", name: "niwa", status: "starting", error: null, failureReason: null },
    });
    expect(starting).toMatchObject({
      kind: "mcp-status",
      server: "niwa",
      status: "pending",
    });

    const ready = incomingOf({
      method: "mcpServer/startupStatus/updated",
      params: { threadId: "t1", name: "niwa", status: "ready", error: null, failureReason: null },
    });
    expect(ready).toMatchObject({
      kind: "mcp-status",
      server: "niwa",
      status: "connected",
    });

    const failed = incomingOf({
      method: "mcpServer/startupStatus/updated",
      params: { threadId: "t1", name: "broken", status: "failed", error: "EACCES: blocked by sandbox", failureReason: null },
    });
    expect(failed).toMatchObject({
      kind: "mcp-status",
      server: "broken",
      status: "failed",
      error: "EACCES: blocked by sandbox",
    });

    const auth = incomingOf({
      method: "mcpServer/startupStatus/updated",
      params: { threadId: "t1", name: "remote", status: "failed", error: "token expired", failureReason: "reauthenticationRequired" },
    });
    expect(auth).toMatchObject({
      kind: "mcp-status",
      server: "remote",
      status: "needs-auth",
      reason: "reauthenticationRequired",
      error: "token expired",
    });

    const cancelled = incomingOf({
      method: "mcpServer/startupStatus/updated",
      params: { threadId: "t1", name: "slow", status: "cancelled", error: null, failureReason: null },
    });
    expect(cancelled).toMatchObject({
      kind: "mcp-status",
      server: "slow",
      status: "disabled",
      reason: "cancelled",
    });
  });
});
