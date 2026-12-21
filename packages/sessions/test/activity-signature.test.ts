import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { stableJson } from "@niwa-labs/core";
import type { JsonValue } from "@niwa-labs/core";
import {
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  DeliveryReceipt,
  Harness,
  SessionControl,
  SessionEvent,
  SessionId,
  SessionState,
  StartedSession,
} from "@niwa-labs/harness";
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import { SessionActivity, sessionRef, sessionStart, sessions } from "../src/index.ts";

const HARNESS = "sig-harness";

function makeHarness(): Harness {
  return {
    id: harnessId(HARNESS),
    kind: harnessKind("sig-kind"),
    machine: machineId("m1"),
    home: "/tmp/sig-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: false,
        ask: false,
        structuredOutput: false,
        launch: { model: false, effort: [], modes: ["auto"] },
        tools: { niwaOnly: false, allow: false },
      },
    },
  };
}

class SigControl implements SessionControl {
  private seq = 0;
  private readonly hubs = new Map<string, LifeEventHub>();

  async start(): Promise<StartedSession> {
    this.seq += 1;
    const id = sessionId(harnessId(HARNESS), `native-${this.seq}`);
    this.hubs.set(id.native, new LifeEventHub());
    return { session: id };
  }

  async resume(): Promise<void> {}

  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask(): Promise<never> {
    throw new Error("not used");
  }

  life(id: SessionId): AsyncIterable<SessionEvent> {
    const hub = this.hubs.get(id.native);
    if (hub === undefined) throw new Error(`unknown session ${id.native}`);
    return hub.stream();
  }

  async state(): Promise<SessionState> {
    return "idle";
  }

  emit(native: string, event: SessionEvent): void {
    this.hubs.get(native)?.emit(event);
  }

  async dispose(): Promise<void> {
    for (const hub of this.hubs.values()) hub.close();
  }
}

/** The signature the activity record is expected to carry for these arguments. */
function sigOf(args: unknown): string {
  return createHash("sha256").update(stableJson(args)).digest("hex").slice(0, 16);
}

describe("session.activity argument signature", () => {
  test("sig is a short lowercase hex digest, and unknown fields are still stripped", () => {
    const ref = sessionRef(sessionId(harnessId(HARNESS), "s"));
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789abcdef" }).success).toBe(true);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789ab" }).success).toBe(true);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789ab0" }).success).toBe(true);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789a" }).success).toBe(false);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789abcdef0" }).success).toBe(false);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789ABCDEF" }).success).toBe(false);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789abcde-", detail: "secret" }).success).toBe(false);
    expect(SessionActivity.schema.safeParse({ session: ref, sig: "0123456789abcdef", detail: "secret" }).data).toEqual({
      session: ref,
      sig: "0123456789abcdef",
    });
  });

  test("distinct arguments and reordered equivalent arguments sign differently and the same, without keeping the arguments", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });

      const firstArgs = { path: "/secret/a.ts", token: "s3cr3t-token" };
      const reorderedArgs = { token: "s3cr3t-token", path: "/secret/a.ts" };
      const otherArgs = { path: "/secret/b.ts", token: "s3cr3t-token" };

      // Turn 1: the first arguments.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 1 });
      control.emit("native-1", {
        kind: "tool-call",
        at: 2,
        callId: "c1",
        name: "Read",
        category: "read",
        target: "/secret/a.ts",
        input: firstArgs,
      });
      control.emit("native-1", { kind: "turn-ended", turn: 1, at: 3, outcome: "completed" });

      // Turn 2: the same arguments with their keys written in another order.
      control.emit("native-1", { kind: "turn-started", turn: 2, at: 4 });
      control.emit("native-1", {
        kind: "tool-call",
        at: 5,
        callId: "c2",
        name: "Read",
        category: "read",
        target: "/secret/a.ts",
        input: reorderedArgs,
      });
      control.emit("native-1", { kind: "turn-ended", turn: 2, at: 6, outcome: "completed" });

      // Turn 3: distinct arguments.
      control.emit("native-1", { kind: "turn-started", turn: 3, at: 7 });
      control.emit("native-1", {
        kind: "tool-call",
        at: 8,
        callId: "c3",
        name: "Read",
        category: "read",
        target: "/secret/b.ts",
        input: otherArgs,
      });
      control.emit("native-1", { kind: "turn-ended", turn: 3, at: 9, outcome: "completed" });

      // Turn 4: a tool call whose harness exposes no arguments has no signature.
      control.emit("native-1", { kind: "turn-started", turn: 4, at: 10 });
      control.emit("native-1", { kind: "tool-call", at: 11, callId: "c4", name: "Grep", category: "search" });
      control.emit("native-1", { kind: "turn-ended", turn: 4, at: 12, outcome: "completed" });

      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 4;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });

      expect(activities.map((data) => data.sig)).toEqual([
        sigOf(firstArgs),
        sigOf(firstArgs),
        sigOf(otherArgs),
        undefined,
      ]);
      expect(activities[0]?.sig).toBe(sigOf({ path: "/secret/a.ts", token: "s3cr3t-token" }));
      expect(activities[0]?.sig).not.toBe(sigOf("s3cr3t-token"));
      expect(activities[1]?.sig).toBe(activities[0]?.sig);
      expect(activities[2]?.sig).not.toBe(activities[0]?.sig);

      // The arguments themselves, their paths and their secrets are never recorded.
      for (const activity of activities as unknown[]) {
        const text = JSON.stringify(activity);
        expect(text).not.toContain("s3cr3t-token");
        expect(text).not.toContain("/secret/");
        expect(text).not.toContain("token");
        expect(text).not.toContain("path");
      }
    } finally {
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("the signature is taken before the throttle and keeps the latest call of the window", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    // Move only the clock the activity throttle reads, so the test does not wait out a window.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });

      const earlier = { command: "cat /secret/a" };
      const latest = { command: "cat /secret/b" };

      // Turn 1: an activity with no arguments opens the throttle window.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 1 });
      control.emit("native-1", { kind: "activity", at: 2, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 1;
      });
      // Inside the window: no record is written for this call, yet its arguments are signed
      // before the throttle drops the event.
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 3,
        callId: "c1",
        name: "Bash",
        category: "shell",
        input: earlier,
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 4, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 2;
      });
      control.emit("native-1", { kind: "turn-ended", turn: 1, at: 5, outcome: "completed" });

      // Turn 2: two suppressed calls inside one window; the record carries the latest one.
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "turn-started", turn: 2, at: 6 });
      control.emit("native-1", { kind: "activity", at: 7, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 3;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 8,
        callId: "c2",
        name: "Bash",
        category: "shell",
        input: earlier,
      });
      await Bun.sleep(20);
      offset += 1_000;
      control.emit("native-1", {
        kind: "tool-call",
        at: 9,
        callId: "c3",
        name: "Bash",
        category: "shell",
        input: latest,
      });
      await Bun.sleep(20);
      offset += 5_000;
      control.emit("native-1", { kind: "activity", at: 10, detail: "work" });
      control.emit("native-1", { kind: "turn-ended", turn: 2, at: 11, outcome: "completed" });

      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 4;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });

      expect(activities.length).toBe(4);
      expect(activities.map((data) => data.sig)).toEqual([
        undefined,
        sigOf(earlier),
        undefined,
        sigOf(latest),
      ]);
      expect(activities[1]?.tool).toBe("Bash");
      expect(activities[3]?.tool).toBe("Bash");

      for (const activity of activities as unknown[]) {
        const text = JSON.stringify(activity);
        expect(text).not.toContain("/secret/");
        expect(text).not.toContain("command");
      }
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("a later activity, result or permission naming another tool does not borrow the pending signature", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const args = { cmd: "secret-command" };
      const namingEvents: Array<{ kind: "activity" | "tool-result" | "permission"; event: Record<string, unknown> }> = [
        { kind: "activity", event: { kind: "activity", at: 4, detail: "work", tool: "Edit" } },
        { kind: "tool-result", event: { kind: "tool-result", at: 4, callId: "r1", name: "Edit", category: "edit", ok: true } },
        { kind: "permission", event: { kind: "permission", at: 4, callId: "p1", tool: "Edit", outcome: "allowed" } },
      ];

      for (const [index, naming] of namingEvents.entries()) {
        const turn = index + 1;
        // The first activity of the turn writes one record and opens the throttle window.
        control.emit("native-1", { kind: "turn-started", turn, at: 1 });
        control.emit("native-1", { kind: "activity", at: 2, detail: "work" });
        await eventually(async () => {
          const activities = await host.records.read({ types: [SessionActivity] });
          return activities.filter((record) => record.data.session === started.ref).length === index * 2 + 1;
        });
        offset += 1_000;
        await Bun.sleep(20);
        control.emit("native-1", {
          kind: "tool-call",
          at: 3,
          callId: `c${String(turn)}`,
          name: "Bash",
          category: "shell",
          input: args,
        });
        await Bun.sleep(20);
        control.emit("native-1", naming.event as never);
        await Bun.sleep(20);
        offset += 5_000;
        await Bun.sleep(20);
        control.emit("native-1", { kind: "activity", at: 5, detail: "work" });
        control.emit("native-1", { kind: "turn-ended", turn, at: 6, outcome: "completed" });
        await eventually(async () => {
          const activities = await host.records.read({ types: [SessionActivity] });
          return activities.filter((record) => record.data.session === started.ref).length === index * 2 + 2;
        });
      }

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toHaveLength(6);
      for (let index = 0; index < namingEvents.length; index += 1) {
        // The tool named by the later event is kept, without the earlier call's signature.
        expect(activities[index * 2 + 1]).toEqual({ session: started.ref, tool: "Edit" });
      }
      expect(JSON.stringify(activities)).not.toContain("secret-command");
      expect(JSON.stringify(activities)).not.toContain(sigOf(args));
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("an invalid tool-call name never attaches its digest to a prior valid tool name", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const goodArgs = { cmd: "ls" };
      const badArgs = { cmd: "cat /etc/passwd" };

      // Turn 1: a valid call followed inside the window by a call whose name is not an identifier.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 1 });
      control.emit("native-1", { kind: "activity", at: 2, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 1;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 3,
        callId: "c1",
        name: "Bash",
        category: "shell",
        input: goodArgs,
      });
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 4,
        callId: "c2",
        name: "ran: cat /etc/passwd",
        category: "shell",
        input: badArgs,
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 5, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 2;
      });
      control.emit("native-1", { kind: "turn-ended", turn: 1, at: 6, outcome: "completed" });

      // Turn 2: an invalid name alone leaves neither a tool nor a signature.
      control.emit("native-1", { kind: "turn-started", turn: 2, at: 7 });
      control.emit("native-1", {
        kind: "tool-call",
        at: 8,
        callId: "c3",
        name: "ran: cat /etc/passwd",
        category: "shell",
        input: badArgs,
      });
      control.emit("native-1", { kind: "turn-ended", turn: 2, at: 9, outcome: "completed" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 3;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toEqual([
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(goodArgs) },
        { session: started.ref },
      ]);
      expect(activities[1]?.sig).not.toBe(sigOf(badArgs));
      expect(JSON.stringify(activities)).not.toContain("/etc/passwd");
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("a matching tool result retains the signature of its call", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const firstArgs = { cmd: "first" };
      const secondArgs = { cmd: "second" };

      // Turn 1: a result naming the same call keeps the call's signature in the window.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 1 });
      control.emit("native-1", { kind: "activity", at: 2, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 1;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 3,
        callId: "c1",
        name: "Bash",
        category: "shell",
        input: firstArgs,
      });
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-result",
        at: 4,
        callId: "c1",
        name: "Bash",
        category: "shell",
        ok: true,
        output: "done",
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 5, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 2;
      });
      control.emit("native-1", { kind: "turn-ended", turn: 1, at: 6, outcome: "completed" });

      // Turn 2: a result with the same tool name and no call id also keeps the signature.
      control.emit("native-1", { kind: "turn-started", turn: 2, at: 7 });
      control.emit("native-1", { kind: "activity", at: 8, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 3;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 9,
        callId: "c2",
        name: "Bash",
        category: "shell",
        input: secondArgs,
      });
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-result",
        at: 10,
        name: "Bash",
        category: "shell",
        ok: true,
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 11, detail: "work" });
      control.emit("native-1", { kind: "turn-ended", turn: 2, at: 12, outcome: "completed" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 4;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toEqual([
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(firstArgs) },
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(secondArgs) },
      ]);
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("a same-name permission with another call id drops the pending signature while the same call keeps it", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const firstArgs = { cmd: "first-command" };
      const secondArgs = { cmd: "second-command" };

      // Turn 1: the permission names another call of the same tool, so the pending signature is dropped.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 1 });
      control.emit("native-1", { kind: "activity", at: 2, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 1;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 3,
        callId: "c1",
        name: "Bash",
        category: "shell",
        input: firstArgs,
      });
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "permission",
        at: 4,
        callId: "c2",
        tool: "Bash",
        outcome: "allowed",
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 5, detail: "work" });
      control.emit("native-1", { kind: "turn-ended", turn: 1, at: 6, outcome: "completed" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 2;
      });

      // Turn 2: the permission names the pending call itself, so the signature is kept.
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "turn-started", turn: 2, at: 7 });
      control.emit("native-1", { kind: "activity", at: 8, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 3;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 9,
        callId: "c3",
        name: "Bash",
        category: "shell",
        input: secondArgs,
      });
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "permission",
        at: 10,
        callId: "c3",
        tool: "Bash",
        outcome: "allowed",
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 11, detail: "work" });
      control.emit("native-1", { kind: "turn-ended", turn: 2, at: 12, outcome: "completed" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 4;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toEqual([
        { session: started.ref },
        { session: started.ref, tool: "Bash" },
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(secondArgs) },
      ]);
      const text = JSON.stringify(activities);
      expect(text).not.toContain("first-command");
      expect(text).not.toContain("second-command");
      expect(text).not.toContain(sigOf(firstArgs));
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("a same-name tool result with another call id drops the pending signature", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const args = { cmd: "result-command" };

      // The result names another call of the same tool, so the pending signature is dropped.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 1 });
      control.emit("native-1", { kind: "activity", at: 2, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 1;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: 3,
        callId: "c1",
        name: "Bash",
        category: "shell",
        input: args,
      });
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-result",
        at: 4,
        callId: "c2",
        name: "Bash",
        category: "shell",
        ok: true,
        output: "done",
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: 5, detail: "work" });
      control.emit("native-1", { kind: "turn-ended", turn: 1, at: 6, outcome: "completed" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === 2;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toEqual([
        { session: started.ref },
        { session: started.ref, tool: "Bash" },
      ]);
      const text = JSON.stringify(activities);
      expect(text).not.toContain("result-command");
      expect(text).not.toContain(sigOf(args));
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("nested objects with reordered keys sign the same while a reordered array signs differently", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const nested = {
        outer: { beta: 2, alpha: 1 },
        rows: [{ second: "b", first: "a" }, { second: "d", first: "c" }],
      };
      const reorderedKeys = {
        rows: [{ first: "a", second: "b" }, { first: "c", second: "d" }],
        outer: { alpha: 1, beta: 2 },
      };
      const reorderedArray = {
        outer: { alpha: 1, beta: 2 },
        rows: [{ first: "c", second: "d" }, { first: "a", second: "b" }],
      };
      const inputs = [nested, reorderedKeys, reorderedArray];

      for (const [index, input] of inputs.entries()) {
        const turn = index + 1;
        const at = index * 6;
        offset += 5_000;
        await Bun.sleep(20);
        control.emit("native-1", { kind: "turn-started", turn, at: at + 1 });
        control.emit("native-1", { kind: "activity", at: at + 2, detail: "work" });
        await eventually(async () => {
          const activities = await host.records.read({ types: [SessionActivity] });
          return activities.filter((record) => record.data.session === started.ref).length === index * 2 + 1;
        });
        offset += 1_000;
        await Bun.sleep(20);
        control.emit("native-1", {
          kind: "tool-call",
          at: at + 3,
          callId: `c${String(turn)}`,
          name: "Bash",
          category: "shell",
          input,
        });
        await Bun.sleep(20);
        offset += 5_000;
        await Bun.sleep(20);
        control.emit("native-1", { kind: "activity", at: at + 4, detail: "work" });
        control.emit("native-1", { kind: "turn-ended", turn, at: at + 5, outcome: "completed" });
        await eventually(async () => {
          const activities = await host.records.read({ types: [SessionActivity] });
          return activities.filter((record) => record.data.session === started.ref).length === index * 2 + 2;
        });
      }

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toEqual([
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(nested) },
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(reorderedKeys) },
        { session: started.ref },
        { session: started.ref, tool: "Bash", sig: sigOf(reorderedArray) },
      ]);
      expect(activities[3]?.sig).toBe(activities[1]?.sig);
      expect(activities[5]?.sig).not.toBe(activities[1]?.sig);
      const text = JSON.stringify(activities);
      expect(text).not.toContain("outer");
      expect(text).not.toContain("rows");
      expect(text).not.toContain("alpha");
      expect(text).not.toContain("second");
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });

  test("falsy defined arguments keep their signature and missing arguments omit it", async () => {
    const home = await tempHome();
    const control = new SigControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      await host.serve();
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const filled = { flag: false, count: 0, label: "", none: null };
      const definedInputs: JsonValue[] = [filled, null, false, 0, ""];

      for (const [index, input] of definedInputs.entries()) {
        const turn = index + 1;
        const at = index * 6;
        offset += 5_000;
        await Bun.sleep(20);
        control.emit("native-1", { kind: "turn-started", turn, at: at + 1 });
        control.emit("native-1", { kind: "activity", at: at + 2, detail: "work" });
        await eventually(async () => {
          const activities = await host.records.read({ types: [SessionActivity] });
          return activities.filter((record) => record.data.session === started.ref).length === index * 2 + 1;
        });
        offset += 1_000;
        await Bun.sleep(20);
        control.emit("native-1", {
          kind: "tool-call",
          at: at + 3,
          callId: `c${String(turn)}`,
          name: "Bash",
          category: "shell",
          input,
        });
        await Bun.sleep(20);
        offset += 5_000;
        await Bun.sleep(20);
        control.emit("native-1", { kind: "activity", at: at + 4, detail: "work" });
        control.emit("native-1", { kind: "turn-ended", turn, at: at + 5, outcome: "completed" });
        await eventually(async () => {
          const activities = await host.records.read({ types: [SessionActivity] });
          return activities.filter((record) => record.data.session === started.ref).length === index * 2 + 2;
        });
      }

      // One more turn with no arguments at all: the tool stays and the signature is omitted.
      const lastTurn = definedInputs.length + 1;
      const lastAt = definedInputs.length * 6;
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "turn-started", turn: lastTurn, at: lastAt + 1 });
      control.emit("native-1", { kind: "activity", at: lastAt + 2, detail: "work" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === definedInputs.length * 2 + 1;
      });
      offset += 1_000;
      await Bun.sleep(20);
      control.emit("native-1", {
        kind: "tool-call",
        at: lastAt + 3,
        callId: "c6",
        name: "Bash",
        category: "shell",
      });
      await Bun.sleep(20);
      offset += 5_000;
      await Bun.sleep(20);
      control.emit("native-1", { kind: "activity", at: lastAt + 4, detail: "work" });
      control.emit("native-1", { kind: "turn-ended", turn: lastTurn, at: lastAt + 5, outcome: "completed" });
      await eventually(async () => {
        const activities = await host.records.read({ types: [SessionActivity] });
        return activities.filter((record) => record.data.session === started.ref).length === definedInputs.length * 2 + 2;
      });

      const activities = (await host.records.read({ types: [SessionActivity] }))
        .filter((record) => record.data.session === started.ref)
        .map((record) => record.data as { session: string; tool?: string; sig?: string });
      expect(activities).toHaveLength(12);
      const signatures = definedInputs.map((_, index) => activities[index * 2 + 1]?.sig);
      expect(signatures).toEqual(definedInputs.map((input) => sigOf(input)));
      expect(new Set(signatures).size).toBe(definedInputs.length);
      expect(activities[definedInputs.length * 2 + 1]).toEqual({ session: started.ref, tool: "Bash" });
      const text = JSON.stringify(activities);
      expect(text).not.toContain("flag");
      expect(text).not.toContain("count");
      expect(text).not.toContain("label");
      expect(text).not.toContain("none");
    } finally {
      Date.now = realNow;
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });
});
