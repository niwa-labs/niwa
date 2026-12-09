import { describe, expect, test } from "bun:test";

import {
  HarnessInstanceRegistry,
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  Harness,
  LifeEvent,
  ResumeOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionMcpStatus,
  harnessGet,
  harnessList,
  sessionGet,
  sessionList,
  sessionResume,
  sessionStart,
  sessions,
} from "../src/index.ts";

const EFFORT_HARNESS = harnessId("effort-harness");

class RecordingControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: Array<{ id: SessionId; options: ResumeOptions | undefined }> = [];
  readonly hub = new LifeEventHub();
  private stateValue: SessionState = "idle";

  constructor(private readonly id: SessionId) {}

  setState(next: SessionState): void {
    this.stateValue = next;
  }

  emit(event: LifeEvent): void {
    this.hub.emit(event);
  }

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    await options.named?.(this.id);
    this.stateValue = "idle";
    return { session: this.id };
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push({ id, options });
    this.stateValue = "idle";
  }

  async send() {
    return { status: "started" as const, turn: 1 };
  }

  async interrupt(): Promise<void> {}
  async state(): Promise<SessionState> {
    return this.stateValue;
  }

  life(): AsyncIterable<LifeEvent> {
    return this.hub.stream();
  }

  async dispose(): Promise<void> {
    this.hub.close();
  }
}

function makeInstance(effort?: string): Harness {
  return {
    id: EFFORT_HARNESS,
    kind: harnessKind("fake"),
    machine: machineId("local"),
    home: "/tmp/effort-harness",
    model: "fake/default",
    ...(effort === undefined ? {} : { effort }),
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: false,
        structuredOutput: false,
        launch: { model: true, effort: ["low", "medium", "high"], modes: ["ask", "auto", "full"] },
        tools: { niwaOnly: false, allow: false },
      },
    },
  };
}

describe("MCP server diagnostics and effort across sessions surfaces", () => {
  test("instance default effort surfaces in harness.list/get, flows into session.start, and can be overridden on start/resume", async () => {
    const home = await tempHome();
    const id = sessionId(EFFORT_HARNESS, "sess-effort-1");
    const control = new RecordingControl(id);
    const registry = new HarnessInstanceRegistry();
    registry.register({ instance: makeInstance("high"), control });
    const niwa = createNiwa({ home: home.path });
    niwa.use(sessions({ harnesses: registry, sandbox: openBoxes() }));
    await niwa.serve();

    try {
      const listed = await niwa.call(harnessList, {});
      expect(listed.items[0]?.effort).toBe("high");
      const got = await niwa.call(harnessGet, { name: EFFORT_HARNESS });
      expect(got.effort).toBe("high");

      // Starting without explicit effort inherits instance default "high".
      const started = await niwa.call(sessionStart, {
        harness: EFFORT_HARNESS,
        prompt: "",
        cwd: home.path,
      });
      expect(started.effort).toBe("high");
      expect(control.starts[0]?.effort).toBe("high");

      const info = await niwa.call(sessionGet, { id: started.session });
      expect(info.effort).toBe("high");

      const all = await niwa.call(sessionList, { managedOnly: true });
      expect(all.sessions[0]?.effort).toBe("high");

      // Cold resume with explicit effort override forwards "low" and validates unsupported values.
      control.setState("unknown");
      await expect(
        niwa.call(sessionResume, { session: started.session, effort: "turbo" }),
      ).rejects.toThrow(/effort/i);

      const resumed = await niwa.call(sessionResume, {
        session: started.session,
        effort: "low",
      });
      expect(resumed.resumed).toBe(true);
      expect(resumed.effort).toBe("low");
      expect(control.resumes.at(-1)?.options?.effort).toBe("low");
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });

  test("LifeEvent mcp-status records SessionMcpStatus with dedup and populates session.get/list mcpServers", async () => {
    const home = await tempHome();
    const id = sessionId(EFFORT_HARNESS, "sess-mcp-1");
    const control = new RecordingControl(id);
    const registry = new HarnessInstanceRegistry();
    registry.register({ instance: makeInstance(), control });
    const niwa = createNiwa({ home: home.path });
    niwa.use(sessions({ harnesses: registry, sandbox: openBoxes() }));
    await niwa.serve();

    try {
      const started = await niwa.call(sessionStart, {
        harness: EFFORT_HARNESS,
        prompt: "",
        cwd: home.path,
      });

      control.emit({ kind: "mcp-status", at: 100, server: "niwa", status: "pending", source: "sdk" });
      // Duplicate consecutive update for the same server should be deduplicated.
      control.emit({ kind: "mcp-status", at: 101, server: "niwa", status: "pending", source: "sdk" });
      control.emit({ kind: "mcp-status", at: 102, server: "niwa", status: "connected", toolCount: 9, source: "sdk" });
      control.emit({
        kind: "mcp-status",
        at: 103,
        server: "broken-mcp",
        status: "failed",
        error: "spawn EACCES",
        reason: "process_crash",
      });

      await eventually(async () => {
        const records = await niwa.records.read({ types: [SessionMcpStatus] });
        return records.length === 3;
      }, 5000, "three deduplicated session.mcp-status records");

      const records = await niwa.records.read({ types: [SessionMcpStatus] });
      expect(records).toHaveLength(3);
      expect(records.map((r) => [r.data.server, r.data.status])).toEqual([
        ["niwa", "pending"],
        ["niwa", "connected"],
        ["broken-mcp", "failed"],
      ]);

      const entry = await niwa.call(sessionGet, { id: started.session });
      expect(entry.mcpServers).toEqual([
        { server: "broken-mcp", status: "failed", error: "spawn EACCES", reason: "process_crash" },
      ]);
      const entryFull = await niwa.call(sessionGet, { id: started.session, detail: "full" });
      expect(entryFull.mcpServers).toEqual([
        { server: "broken-mcp", status: "failed", error: "spawn EACCES", reason: "process_crash" },
        { server: "niwa", status: "connected", toolCount: 9, source: "sdk" },
      ]);
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });
});
