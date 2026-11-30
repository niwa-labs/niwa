import { describe, expect, test } from "bun:test";

import { eventAction } from "../src/protocol.ts";

describe("OpenCode MCP status event routing", () => {
  test("routes mcp.status.changed into mcp-status action for the named server", () => {
    const action = eventAction(
      {
        id: "ev-1",
        created: 1000,
        type: "mcp.status.changed",
        data: { server: "niwa" },
      } as never,
      new Map(),
    );
    expect(action).toEqual({ do: "mcp-status", server: "niwa" });

    const empty = eventAction(
      {
        id: "ev-2",
        created: 1001,
        type: "mcp.status.changed",
        data: { server: "" },
      } as never,
      new Map(),
    );
    expect(empty).toEqual({ do: "ignore" });
  });
});
