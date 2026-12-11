// Built-in workflow that runs scheduled freeform agent prompts triggered by dynamic timers
// carrying `payload.kind === "niwa.scheduled-prompt"`.
import { runScheduledTurn } from "@niwa-labs/flow";
import type { ScheduledSessionMode } from "@niwa-labs/flow";
import type { BoxItem, ScriptApi, SessionPrompt } from "@niwa-labs/script";

declare const call: ScriptApi["call"];
declare const workflow: ScriptApi["workflow"];
declare const z: ScriptApi["z"];

interface ScheduledPromptTrigger {
  data: {
    timer: string;
    due: number;
    at: number;
    fireCount?: number;
    owner?: { kind: string; id: string };
    payload?: Record<string, unknown>;
  };
}

type NotifyAddress =
  | { kind: "owner" }
  | { kind: "agent"; id: string }
  | { kind: "client"; id: string }
  | { kind: "task"; id: string }
  | { kind: "strategy"; id: string }
  | { kind: "session"; harness: string; id: string };

const BoxItemSchema = z.union([
  z.string().min(1),
  z.object({ read: z.string().min(1) }),
  z.object({ write: z.string().min(1) }),
  z.object({ net: z.string().min(1) }),
]);

const PromptSectionSchema = z.object({
  id: z.string().min(1),
  tier: z.enum(["constant", "stable", "volatile"]),
  text: z.string(),
});

const ScheduledPromptPayloadSchema = z.object({
  kind: z.literal("niwa.scheduled-prompt"),
  prompt: z.union([
    z.string().min(1),
    z.object({
      sections: z.array(PromptSectionSchema).min(1),
    }),
  ]),
  sessionMode: z.enum(["fresh", "dedicated", "target"]).optional(),
  targetSession: z.string().min(1).optional(),
  sessionKey: z.string().min(1).optional(),
  namespace: z.string().min(1).optional(),
  compactBeforeTurn: z.boolean().optional(),
  keepOpen: z.boolean().optional(),
  harness: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  mode: z.enum(["ask", "auto", "full"]).optional(),
  tools: z.union([z.enum(["all", "niwa-only"]), z.object({ allow: z.array(z.string().min(1)) })]).optional(),
  visible: z.array(z.string().min(1)).optional(),
  box: z
    .union([
      z.literal(false),
      z.literal("harness"),
      z.object({ allow: z.array(BoxItemSchema) }),
      z.object({ only: z.array(BoxItemSchema) }),
    ])
    .optional(),
  notifyTo: z.unknown().optional(),
});

function parseNotifyAddress(raw: unknown): NotifyAddress | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "owner") return { kind: "owner" };
    if (trimmed.startsWith("agent:") && trimmed.length > 6) return { kind: "agent", id: trimmed.slice(6) };
    if (trimmed.startsWith("client:") && trimmed.length > 7) return { kind: "client", id: trimmed.slice(7) };
    throw new TypeError(`scheduled-prompt: invalid notifyTo shorthand "${trimmed}"`);
  }
  if (typeof raw === "object") {
    const candidate = raw as Record<string, unknown>;
    if (candidate.kind === "owner") return { kind: "owner" };
    if (
      (candidate.kind === "agent" || candidate.kind === "client" || candidate.kind === "task" || candidate.kind === "strategy") &&
      typeof candidate.id === "string" &&
      candidate.id.length > 0
    ) {
      return { kind: candidate.kind, id: candidate.id };
    }
    if (
      candidate.kind === "session" &&
      typeof candidate.harness === "string" &&
      candidate.harness.length > 0 &&
      typeof candidate.id === "string" &&
      candidate.id.length > 0
    ) {
      return { kind: "session", harness: candidate.harness, id: candidate.id };
    }
  }
  throw new TypeError("scheduled-prompt: notifyTo must be an Address object or shorthand (owner, agent:<id>, client:<id>)");
}

function sessionModeOf(
  timer: string,
  payload: ReturnType<typeof ScheduledPromptPayloadSchema.parse>,
): ScheduledSessionMode {
  const kind = payload.sessionMode ?? "fresh";
  if (kind === "dedicated") {
    return {
      mode: "dedicated",
      sessionKey: payload.sessionKey ?? timer,
      ...(payload.namespace === undefined ? {} : { namespace: payload.namespace }),
      ...(payload.compactBeforeTurn === undefined ? {} : { compactBeforeTurn: payload.compactBeforeTurn }),
    };
  }
  if (kind === "target") {
    if (payload.targetSession === undefined) {
      throw new TypeError('scheduled-prompt: sessionMode "target" requires "targetSession" in payload');
    }
    return { mode: "target", sessionId: payload.targetSession };
  }
  return { mode: "fresh" };
}

export default workflow(
  {
    description: "Run scheduled agent prompts triggered by dynamic timers",
    on: [{ type: "timer.fired", filter: { "payload.kind": "niwa.scheduled-prompt" } }],
    uses: ["*"],
    output: z.object({
      timer: z.string(),
      session: z.string(),
      mode: z.enum(["fresh", "dedicated", "target"]),
      reused: z.boolean(),
      answer: z.string(),
      notified: z.boolean(),
    }),
  },
  async (trigger: ScheduledPromptTrigger) => {
    if (trigger.data.owner !== undefined && trigger.data.owner.kind !== "owner") {
      throw new Error(
        `scheduled-prompt only runs timers owned by the owner (got ${trigger.data.owner.kind}:${trigger.data.owner.id})`,
      );
    }

    const payload = ScheduledPromptPayloadSchema.parse(trigger.data.payload);
    const session = sessionModeOf(trigger.data.timer, payload);
    const notifyTo = parseNotifyAddress(payload.notifyTo);

    const result = await runScheduledTurn({
      prompt: payload.prompt as SessionPrompt,
      session,
      ...(payload.harness === undefined ? {} : { harness: payload.harness }),
      ...(payload.model === undefined ? {} : { model: payload.model }),
      ...(payload.effort === undefined ? {} : { effort: payload.effort }),
      ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
      ...(payload.mode === undefined ? {} : { mode: payload.mode }),
      ...(payload.tools === undefined ? {} : { tools: payload.tools }),
      ...(payload.visible === undefined ? {} : { visible: payload.visible }),
      ...(payload.box === undefined ? {} : { box: payload.box as false | "harness" | { allow: BoxItem[] } | { only: BoxItem[] } }),
      ...(payload.keepOpen === undefined ? {} : { keepOpen: payload.keepOpen }),
      key: "turn",
    });

    let notified = false;
    const trimmed = result.answer.trim();
    if (notifyTo !== undefined && trimmed.length > 0) {
      await call(
        "message.send",
        { to: notifyTo, body: { type: "update", text: trimmed } },
        { label: "notify" },
      );
      notified = true;
    }

    return {
      timer: trigger.data.timer,
      session: result.session,
      mode: result.mode,
      reused: result.reused,
      answer: result.answer,
      notified,
    };
  },
);
