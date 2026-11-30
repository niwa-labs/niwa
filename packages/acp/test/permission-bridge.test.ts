import { PassThrough } from "node:stream";

import { expect, test } from "bun:test";

import { OptionIdSchema } from "@niwa-labs/core";
import type { Answer } from "@niwa-labs/core";
import { sessionId as makeSessionId } from "@niwa-labs/harness";
import type { ReverseHandler } from "@niwa-labs/harness";

import {
  ACP_PERMISSION_CANCELLED,
  AcpPermissionBridge,
  acpPermissionAsk,
  acpPermissionReply,
  attachStdioAcp,
  pickPermissionOption,
} from "../src/index.ts";
import type { AcpPermissionReply, AcpPermissionRequest, AgentRequest, RequestId } from "../src/index.ts";

function permissionRequest(
  id: RequestId,
  overrides: {
    sessionId?: string;
    toolCall?: Record<string, unknown>;
    options?: Array<Record<string, unknown>>;
  } = {},
): AgentRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: overrides.sessionId ?? "sess-1",
      toolCall: overrides.toolCall ?? {
        toolCallId: "tc-1",
        title: "Run bash",
        name: "bash",
        kind: "execute",
        rawInput: { command: "ls -la" },
      },
      options: overrides.options ?? [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
      ],
    },
  };
}

test("pickPermissionOption prefers once-only options, falls back safely, and never invents unknown ids", () => {
  const options = [
    { optionId: "always-yes", kind: "allow_always" },
    { optionId: "once-yes", kind: "allow_once" },
    { optionId: "always-no", kind: "reject_always" },
    { optionId: "once-no", kind: "reject_once" },
  ];
  expect(pickPermissionOption(options, "allow")).toBe("once-yes");
  expect(pickPermissionOption(options, "deny")).toBe("once-no");
  expect(pickPermissionOption(options, "allow", "always-yes")).toBe("always-yes");
  expect(pickPermissionOption(options, "allow", "nonexistent")).toBeUndefined();

  // Never auto-selects allow_always unless explicitly requested via preferredId.
  expect(pickPermissionOption([{ optionId: "a", kind: "allow_always" }], "allow")).toBeUndefined();
  expect(pickPermissionOption([{ optionId: "allow_always" }], "allow")).toBeUndefined();
  expect(pickPermissionOption([{ optionId: "allow-custom" }], "allow")).toBe("allow-custom");
  expect(pickPermissionOption([{ optionId: "r", kind: "reject_always" }], "deny")).toBe("r");
  expect(pickPermissionOption([{ optionId: "deny-custom" }], "deny")).toBe("deny-custom");
  expect(pickPermissionOption([], "allow")).toBeUndefined();
});

test("AcpPermissionBridge defaults policy to fail-closed deny when omitted", async () => {
  const defaultBridge = new AcpPermissionBridge();
  expect(await defaultBridge.handle(permissionRequest(1))).toEqual({
    outcome: { outcome: "selected", optionId: "reject_once" },
  });
  expect(
    await defaultBridge.handle(
      permissionRequest(2, { options: [{ optionId: "allow_once", kind: "allow_once" }] }),
    ),
  ).toEqual({ outcome: { outcome: "cancelled" } });
});

test("AcpPermissionBridge supports allow, deny, and custom policy functions", async () => {
  const replies: Array<{ id: RequestId; result: AcpPermissionReply }> = [];
  const allowBridge = new AcpPermissionBridge({
    policy: "allow",
    reply: (id, result) => replies.push({ id, result }),
  });
  expect(await allowBridge.handle(permissionRequest(1))).toEqual({
    outcome: { outcome: "selected", optionId: "allow_once" },
  });
  expect(replies).toEqual([{ id: 1, result: { outcome: { outcome: "selected", optionId: "allow_once" } } }]);

  const denyBridge = new AcpPermissionBridge({ policy: "deny" });
  expect(await denyBridge.handle(permissionRequest(2))).toEqual({
    outcome: { outcome: "selected", optionId: "reject_once" },
  });

  // No matching options -> cancelled.
  expect(await allowBridge.handle(permissionRequest(3, { options: [{ optionId: "reject_once", kind: "reject_once" }] }))).toEqual(
    acpPermissionReply(ACP_PERMISSION_CANCELLED),
  );

  // Custom policy sees parsed fields, honors valid optionId, and fails closed on throw.
  const seen: AcpPermissionRequest[] = [];
  const customBridge = new AcpPermissionBridge({
    policy: async (req) => {
      seen.push(req);
      if (req.tool === "throw") throw new Error("boom");
      if (req.tool === "pick-specific") return { behavior: "allow", optionId: "allow_always" };
      if (req.tool === "pick-unknown") return { behavior: "allow", optionId: "fabricated" };
      return { behavior: "deny", message: "no" };
    },
  });
  expect(
    await customBridge.handle(
      permissionRequest(4, {
        toolCall: { toolCallId: "tc-4", title: "pick-specific", kind: "edit", rawInput: { f: "a" }, locations: [{ path: "/tmp/a" }] },
      }),
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "allow_always" } });
  expect(seen[0]).toMatchObject({
    requestId: 4,
    sessionId: "sess-1",
    tool: "pick-specific",
    toolCallId: "tc-4",
    kind: "edit",
    input: { f: "a" },
    locations: ["/tmp/a"],
  });

  expect(await customBridge.handle(permissionRequest(5, { toolCall: { title: "throw" } }))).toEqual({
    outcome: { outcome: "selected", optionId: "reject_once" },
  });
  expect(await customBridge.handle(permissionRequest(6, { toolCall: { title: "pick-unknown" } }))).toEqual({
    outcome: { outcome: "cancelled" },
  });
});

test("acpPermissionAsk exposes only once-only options and maps answers cleanly", () => {
  const req = permissionRequest(1, {
    toolCall: {
      toolCallId: "tc-1",
      title: "Edit file",
      name: "write_file",
      kind: "edit",
      rawInput: { path: "src/a.ts", content: "x".repeat(600) },
      locations: [{ path: "src/a.ts" }],
    },
  });
  const ask = acpPermissionAsk(req.params);
  expect(ask.question.kind).toBe("permission");
  if (ask.question.kind !== "permission") throw new Error("expected permission question");
  expect(ask.question.title).toBe("Edit file");
  expect(ask.question.detail?.length).toBeLessThanOrEqual(500);
  expect(ask.question.subject).toEqual({ tool: "write_file", kind: "edit", target: "src/a.ts" });
  expect(ask.question.options.map((o) => [String(o.id), o.flavor])).toEqual([
    ["allow_once", "allow_once"],
    ["reject_once", "reject_once"],
  ]);

  expect(ask.outcomeOf({ ids: [OptionIdSchema.parse("allow_once")] })).toEqual({
    outcome: "selected",
    optionId: "allow_once",
  });
  expect(ask.outcomeOf({ ids: [OptionIdSchema.parse("allow_always")] })).toEqual({ outcome: "cancelled" });
  expect(ask.outcomeOf({ cancelled: true })).toEqual({ outcome: "cancelled" });

  // Empty once-only options produce a safe REJECT_ONLY fallback that always encodes as cancelled.
  const emptyAsk = acpPermissionAsk({ toolCall: { title: "Unknown" }, options: [{ optionId: "allow_always", kind: "allow_always" }] });
  expect(emptyAsk.outcomeOf({ ids: [OptionIdSchema.parse("cancel")] })).toEqual({ outcome: "cancelled" });
});

test("AcpPermissionBridge bridges interactive ReverseHandler with tool-call enrichment and setReverse", async () => {
  const sid = makeSessionId("h", "sess-1");
  const asked: Array<{ title: string; tool?: string; target?: string; method: string }> = [];
  const reverse: ReverseHandler = async (session, request) => {
    expect(session).toEqual(sid);
    if (request.question.kind === "permission") {
      asked.push({
        title: request.question.title,
        tool: request.question.subject.tool,
        target: request.question.subject.target,
        method: request.raw.method,
      });
    }
    return { ids: [OptionIdSchema.parse("allow_once")] };
  };

  const bridge = new AcpPermissionBridge({
    policy: "deny",
    reverse,
    sessionId: () => sid,
    expectedSessionId: () => "sess-1",
    enrich: (toolCallId) =>
      toolCallId === "tc-9"
        ? { title: "Read secret", name: "read_file", kind: "read", locations: [{ path: "/repo/a.ts" }] }
        : undefined,
  });

  // Request omits title/name/kind/locations -> filled from enrich("tc-9").
  const result = await bridge.handle(
    permissionRequest("r-1", {
      toolCall: { toolCallId: "tc-9" },
    }),
  );
  expect(result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
  expect(asked).toEqual([
    { title: "Read secret", tool: "read_file", target: "/repo/a.ts", method: "session/request_permission" },
  ]);

  // Mismatched sessionId cancels without calling reverse.
  expect(await bridge.handle(permissionRequest("r-2", { sessionId: "other-session" }))).toEqual({
    outcome: { outcome: "cancelled" },
  });
  expect(asked).toHaveLength(1);

  // Clearing reverse falls back to policy ("deny").
  bridge.setReverse(undefined);
  expect(await bridge.handle(permissionRequest("r-3"))).toEqual({
    outcome: { outcome: "selected", optionId: "reject_once" },
  });
});

test("AcpPermissionBridge cancels by requestId, toolCallId, cancelAll, and dispose even if handler ignores signal", async () => {
  const sid = makeSessionId("h", "sess-1");
  const signals = new Map<string, AbortSignal>();
  const resolvers = new Map<string, (answer: Answer) => void>();
  const replies: Array<{ id: RequestId; result: AcpPermissionReply }> = [];

  const reverse: ReverseHandler = (_session, request) => {
    const title = request.question.title;
    signals.set(title, request.signal);
    return new Promise<Answer>((resolve) => {
      resolvers.set(title, resolve);
    });
  };

  const bridge = new AcpPermissionBridge({
    reverse,
    sessionId: () => sid,
    reply: (id, result) => replies.push({ id, result }),
  });

  // 1. Cancel specific requestId (e.g. $/cancel_request).
  const p1 = bridge.handle(permissionRequest(10, { toolCall: { toolCallId: "tc-a", title: "req-10" } }));
  const p2 = bridge.handle(permissionRequest(11, { toolCall: { toolCallId: "tc-b", title: "req-11" } }));
  expect(bridge.pending).toBe(2);

  // Duplicate in-flight id is cancelled immediately without affecting original p1.
  expect(await bridge.handle(permissionRequest(10))).toEqual({ outcome: { outcome: "cancelled" } });
  expect(bridge.pending).toBe(2);

  expect(bridge.cancel(10)).toBe(true);
  expect(bridge.cancel(999)).toBe(false);
  expect(signals.get("req-10")?.aborted).toBe(true);
  expect(signals.get("req-11")?.aborted).toBe(false);
  // Resolves immediately even though resolvers.get("req-10") was NEVER resolved!
  expect(await p1).toEqual({ outcome: { outcome: "cancelled" } });

  // Late resolution of the cancelled reverse handler must not double-reply.
  resolvers.get("req-10")?.({ ids: [OptionIdSchema.parse("allow_once")] });
  await Promise.resolve();
  expect(replies.filter((r) => r.id === 10)).toHaveLength(2); // duplicate + cancel, no 3rd late reply

  // 2. Cancel by toolCallId (e.g. _niwa/cancel_request).
  expect(bridge.cancelToolCall("tc-b")).toBe(1);
  expect(await p2).toEqual({ outcome: { outcome: "cancelled" } });
  expect(bridge.pending).toBe(0);

  // 3. cancelAll cancels everything on turn end, leaving bridge usable for next turn.
  const p3 = bridge.handle(permissionRequest(12, { toolCall: { toolCallId: "tc-c", title: "req-12" } }));
  expect(bridge.cancelAll()).toBe(1);
  expect(await p3).toEqual({ outcome: { outcome: "cancelled" } });
  expect(bridge.disposed).toBe(false);

  // Bridge still works for a new turn after cancelAll.
  const p4 = bridge.handle(permissionRequest(13, { toolCall: { toolCallId: "tc-d", title: "req-13" } }));
  resolvers.get("req-13")?.({ ids: [OptionIdSchema.parse("allow_once")] });
  expect(await p4).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

  // 4. dispose cancels pending and rejects future requests with cancelled.
  const p5 = bridge.handle(permissionRequest(14, { toolCall: { toolCallId: "tc-e", title: "req-14" } }));
  expect(bridge.dispose()).toBe(1);
  expect(bridge.disposed).toBe(true);
  expect(await p5).toEqual({ outcome: { outcome: "cancelled" } });
  expect(await bridge.handle(permissionRequest(15))).toEqual({ outcome: { outcome: "cancelled" } });
});

test("attachStdioAcp and AcpPermissionBridge work seamlessly end-to-end over stdio streams", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sentToAgent: Array<Record<string, unknown>> = [];
  stdin.setEncoding("utf8");
  let buf = "";
  stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      sentToAgent.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      buf = buf.slice(nl + 1);
    }
  });

  let bridge!: AcpPermissionBridge;
  const wire = attachStdioAcp(
    { stdin, stdout },
    {
      onRequest: (req) => {
        if (req.method === "session/request_permission") void bridge.handle(req);
      },
      onNotification: (note) => {
        if (note.method === "$/cancel_request" && typeof note.params === "object" && note.params !== null) {
          const id = (note.params as { requestId?: RequestId }).requestId;
          if (id !== undefined) bridge.cancel(id);
        }
      },
    },
  );
  bridge = new AcpPermissionBridge({
    policy: "allow",
    reply: (id, result) => {
      wire.client.reply(id, result);
    },
  });

  stdout.write(`${JSON.stringify(permissionRequest("perm-1"))}\n`);
  await Bun.sleep(10);

  expect(sentToAgent).toEqual([
    {
      jsonrpc: "2.0",
      id: "perm-1",
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    },
  ]);

  bridge.dispose();
  wire.close("done");
});
