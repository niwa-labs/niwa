/**
 * The records entry of the agent module: what another plugin may import from it. The definition of an
 * agent, the records the module writes, the typed references of its actions and the hooks a later plugin
 * reads (the sections of a briefing, the digests of attached sessions); no factory and nothing that runs.
 *
 * An agent is a lasting actor with a name, called at `agent:<name>`. Its definition says what it runs on,
 * what it is told and what it may reach; which session it is on, what waits in its inbox and which native
 * sessions are attached to it are facts of the journal, folded when they are needed.
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import { Address, ArtifactRefSchema, actionRef, providerWrote, record, stableJson } from "@niwa-labs/core";
import { ReplyRoute } from "@niwa-labs/messages/records";
import { offerKey, trigger } from "@niwa-labs/plugin";
import type { OfferKey, Trigger } from "@niwa-labs/plugin";
import { DeliveryReceiptSchema } from "@niwa-labs/sessions/records";

/** The name of an agent: lowercase words joined by `-`, `_` or `.`; its address is `agent:<name>`. */
export const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "an agent's name is lowercase letters, digits, '.', '_' or '-', at most 64");
export type AgentName = z.output<typeof AgentName>;

/** The tools an agent's sessions may use: the harness's own, only niwa's, or exactly these of the harness's own. */
export const AgentTools = z.union([z.literal("all"), z.literal("niwa-only"), z.object({ allow: z.array(z.string().min(1)) }).strict()]);
export type AgentTools = z.output<typeof AgentTools>;

/** The project an agent is bound to: the directory its sessions work in, and the direction it leads, when it leads one. */
export const AgentProject = z.object({ cwd: z.string().min(1), direction: z.string().min(1).optional() }).strict();
export type AgentProject = z.output<typeof AgentProject>;

/**
 * What an agent is: what it runs on (a harness installation, or a role the composition maps to one), what
 * its sessions are told (its prompt, and its character apart from it), its hands (the niwa actions its
 * sessions see: what is offered to the model; each call is still held to the session's grant), the tools
 * of the harness it may use, and the project it is bound to.
 */
export const AgentDefinition = z
  .object({
    name: AgentName.describe("Unique agent identifier"),
    harness: z.string().min(1).optional().describe("Pinned harness installation id"),
    role: z.string().min(1).optional().describe("Role name resolving harness/model seat"),
    /** Optional model override for sessions started for this agent. */
    model: z.string().min(1).optional().describe("Model id override"),
    /** Optional reasoning effort level for sessions started for this agent. */
    effort: z.string().min(1).optional().describe("Reasoning effort level"),
    prompt: z.string().min(1).describe("Core instructions prompt"),
    character: z.string().min(1).optional().describe("Optional persona and communication style"),
    hands: z.array(z.string().min(1)).default([]).describe("Niwa action names visible to the agent (default [])"),
    tools: AgentTools.default("all").describe("Harness tool policy (\"all\" default, \"niwa-only\", or { allow })"),
    project: AgentProject.optional().describe("Project binding ({ cwd, direction? })"),
  })
  .strict()
  .refine((definition) => (definition.harness === undefined) !== (definition.role === undefined), "an agent runs on a harness or on a role, exactly one of them");
export type AgentDefinition = z.output<typeof AgentDefinition>;
export type AgentDefinitionInput = z.input<typeof AgentDefinition>;

/** Compact projection of an agent's definition (preserves `project` for downstream plugins like memory). */
export const AgentDefinitionSummary = z.object({
  name: AgentName,
  harness: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  tools: AgentTools,
  project: AgentProject.optional(),
  handsCount: z.number().int().nonnegative(),
  hasPrompt: z.boolean(),
  hasCharacter: z.boolean(),
});
export type AgentDefinitionSummary = z.output<typeof AgentDefinitionSummary>;

/** The parts of a definition that are versioned apart: a session started from it says the version of each. */
export const DEFINITION_PARTS = ["model", "effort", "prompt", "character", "hands", "tools", "project"] as const;
export type DefinitionPart = (typeof DEFINITION_PARTS)[number];

/** The version of a part: the first twelve hex digits of the SHA-256 of its value. */
export const PartVersion = z.string().regex(/^[0-9a-f]{12}$/);

/** The versions of the parts a definition has. */
export const PartVersions = z.partialRecord(z.enum(DEFINITION_PARTS), PartVersion);
export type PartVersions = z.output<typeof PartVersions>;

/** The versions of the parts of a definition; a part the definition does not have has none. */
export function partVersions(definition: AgentDefinition): PartVersions {
  const versions: PartVersions = {};
  for (const part of DEFINITION_PARTS) {
    const value = definition[part];
    if (value !== undefined) versions[part] = createHash("sha256").update(stableJson(value)).digest("hex").slice(0, 12);
  }
  return versions;
}

/** A session as the sessions module names it: `<harness> <native>`. */
export const SessionRefText = z.string().regex(/^\S+ \S+$/, "a session is named `<harness> <native>`");

/** An agent was made while the host ran (`agent.create`); one in the composition needs no record. */
export const AgentCreated = record("agent.created", z.object({ agent: AgentName, definition: AgentDefinition }));

/** How an agent's new main session came to be: its first, or one seeded from the session before it. */
export const SessionOrigin = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("first") }),
  z.object({
    kind: z.literal("seeded"),
    /** The session before it, which the seed points back to. */
    from: SessionRefText,
    /** What the seed is: the harness's own compaction summary, or a brief niwa read from the transcript. */
    seed: z.enum(["compaction", "transcript"]),
  }),
]);

/**
 * An agent got a new main session. The role it was started under and the version of each part of the
 * definition are written with it, so what a verdict of that session rested on is known later.
 */
export const AgentSessionStarted = record(
  "agent.session.started",
  z.object({
    agent: AgentName,
    session: SessionRefText,
    /** The id niwa gave the session (`s-…`). */
    id: z.string().min(1),
    /** The harness installation the session runs on. */
    harness: z.string().min(1),
    /** The role the harness was chosen by, when the agent runs on a role. */
    role: z.string().min(1).optional(),
    firstTurn: z.object({ turn: z.string(), receipt: DeliveryReceiptSchema.optional() }).optional(),
    parts: PartVersions,
    origin: SessionOrigin,
  }),
);

/** Who a turn is from. An address, or niwa itself (a handler, a workflow run): a fact niwa states. */
export const TurnAuthor = z.union([Address, z.object({ kind: z.literal("niwa"), by: z.string().min(1) }).strict()]);
export type TurnAuthor = z.output<typeof TurnAuthor>;

/** Where a fact came from, when it is more than its author: the digest of an attached session, from a locator up to one. */
export const TurnSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("session-digest"),
    session: SessionRefText,
    /** The locator the digest was read after; absent from the start of the transcript. */
    from: z.string().min(1).optional(),
    /** The last record the digest holds: where the next digest of the session is read after. */
    upto: z.string().min(1),
  }),
  z.object({ kind: z.literal("task"), task: z.string().min(1) }),
]);
export type TurnSource = z.output<typeof TurnSource>;

/** The id of a turn: the id of the message it carries, or `fact-<hex>` for a fact. */
export const TurnId = z.string().regex(/^(msg|fact)-[0-9a-f]{6,16}$/);

/**
 * A turn waits in an agent's inbox: a message to its address, or a fact it was told.
 *
 * The author is kept as it was, and the turn carries no rights of its author: the session it reaches holds
 * its own grant, made from the agent's hands, whoever wrote.
 */
export const AgentTurnQueued = record(
  "agent.turn.queued",
  z.object({
    agent: AgentName,
    turn: TurnId,
    kind: z.enum(["message", "fact"]),
    author: TurnAuthor,
    replyTo: ReplyRoute.optional(),
    text: z.string(),
    /** The text, kept as an artifact when it is larger than a record may hold. Ref wins over `text`. */
    textArtifact: ArtifactRefSchema.optional(),
    source: TurnSource.optional(),
    attachment: z.string().optional(),
    more: z.boolean().optional(),
  }),
  { providerOnly: "agents" },
);

/** The main session and delivery path selected before this turn touches a harness. */
export const AgentTurnRouted = record("agent.turn.routed", z.object({
  agent: AgentName, turn: TurnId, session: SessionRefText.optional(), held: z.boolean(),
}), { providerOnly: "agents" });

/** A turn reached the agent's main session. */
export const AgentTurnDelivered = record(
  "agent.turn.delivered",
  z.object({ agent: AgentName, turn: TurnId, session: SessionRefText, receipt: DeliveryReceiptSchema }),
  { providerOnly: "agents" },
);

/** The session accepted a routed turn and answered it. Each turn has one reply. */
export const AgentTurnReplied = record("agent.turn.replied", z.object({
  agent: AgentName, turn: TurnId, text: z.string().min(1), replyTo: ReplyRoute,
}), {
  providerOnly: "agents",
  guard: {
    group: "agent.turn.reply",
    key: (reply) => reply.turn,
    initial: () => false,
    admit: (answered) => answered ? { code: "already-answered", reason: "The turn already has a reply" } : undefined,
    fold: (answered, _reply, row) => answered || providerWrote(row, "agents"),
  },
});

/** A turn did not reach the agent: `unsent` when it surely did not go, `possibly-sent` when it may have. */
export const AgentTurnFailed = record(
  "agent.turn.failed",
  z.object({ agent: AgentName, turn: TurnId, status: z.enum(["unsent", "possibly-sent"]), reason: z.string() }),
  { providerOnly: "agents" },
);

/**
 * A native session was attached to an agent. A session is attached to one agent: a new attachment replaces
 * the one before. `from` is the last record of the transcript when it was attached: what the agent learns
 * of the session begins after it, and what came before is in the briefing's place, not in a digest.
 */
export const AgentAttached = record(
  "agent.attached",
  z.object({ agent: AgentName, session: SessionRefText, cwd: z.string().min(1), from: z.string().min(1).optional(), pending: z.literal(true).optional() }),
);

/**
 * An attached session paused or ended: what it did since the last digest is due to its agent. Only the
 * sessions attached to an agent have one, so the workflow that reads the digest runs for them alone.
 */
export const AgentDigestDue = record("agent.digest.due", z.object({ agent: AgentName, session: SessionRefText, attachment: z.string(), ended: z.boolean() }));

/** A native session was let go of. */
export const AgentDetached = record("agent.detached", z.object({ agent: AgentName, session: SessionRefText }));

/** The journal position before an attach or detach starts changing a watch. */
export const AgentAttachmentChanging = record("agent.attachment.changing", z.object({ session: SessionRefText }));

/** A transcript boundary established without sending a fact. */
export const AgentDigestAdvanced = record("agent.digest.advanced", z.object({
  session: SessionRefText, attachment: z.string(), upto: z.string().optional(), operation: z.string(), more: z.boolean(),
}));

/** The record types the module declares. */
export const AGENT_TYPES = [AgentCreated, AgentSessionStarted, AgentTurnRouted, AgentTurnQueued, AgentTurnDelivered, AgentTurnReplied, AgentTurnFailed, AgentAttached, AgentDetached, AgentDigestDue, AgentAttachmentChanging, AgentDigestAdvanced] as const;

/**
 * The digests of attached sessions, as they reach an agent: what a plugin that takes them in (a memory)
 * subscribes to. The fact carries the agent, the text and where in the transcript it was read.
 */
export const SessionDigestTaken: Trigger<z.output<typeof AgentTurnQueued.schema>> = trigger(AgentTurnQueued, {
  name: "agent.turn.queued:session-digest",
  filter: { "source.kind": "session-digest" },
});

/** A section a plugin adds to every briefing: the action that writes it, asked with `{ agent }`, answering `{ text }`. */
export interface BriefingSection {
  /** The heading of the section. */
  readonly title: string;
  /** The action that writes it: input `BriefingSectionInput`, output `BriefingSectionOutput`. */
  readonly action: string;
}

/** Where a plugin offers a section of the briefing (`api.offer(AGENT_BRIEFING, { title, action })`). */
export const AGENT_BRIEFING: OfferKey<BriefingSection> = offerKey("agent.briefing", "agents");

/** What the action of a briefing section is asked with. */
export const BriefingSectionInput = z.object({ agent: AgentName });
/** What it answers: the text of the section; an empty text leaves the section out. */
export const BriefingSectionOutput = z.object({
  text: z.string(),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().min(1).optional(),
  truncated: z.boolean().optional(),
});

/**
 * A section a plugin adds to the prompt of an agent's sessions: the action that writes it, asked with `{ agent }` when a
 * session of the agent starts, answering `{ text }`. It goes as a stable section after the agent's own prompt, so what it
 * says is read live at each start (a charter that grows), not fixed when the plugin is set up. An empty text leaves it out.
 */
export interface PromptSectionOffer {
  /** Its name among the sections of the offering plugin; the session sees it as `<plugin>:<id>`. */
  readonly id: string;
  /** The action that writes it: input `PromptSectionInput`, output `PromptSectionOutput`. */
  readonly action: string;
  /** The agent whose sessions it is for; absent, every agent's. */
  readonly agent?: string;
}

/** Where a plugin offers a section of the prompt of an agent's sessions (`api.offer(AGENT_PROMPT_SECTION, { id, action })`). */
export const AGENT_PROMPT_SECTION: OfferKey<PromptSectionOffer> = offerKey("agent.prompt", "agents");

/** What the action of a prompt section is asked with. */
export const PromptSectionInput = z.object({ agent: AgentName });
/** What it answers: the text of the section; an empty text leaves the section out. */
export const PromptSectionOutput = z.object({ text: z.string() });

/** One agent as the list shows it. */
export const AgentStatus = z.enum(["new", "working", "asleep"]);
export type AgentStatus = z.output<typeof AgentStatus>;

const AgentItem = z.object({
  name: AgentName,
  address: z.object({ kind: z.literal("agent"), id: AgentName }),
  /** Where the agent is defined: the composition, or `agent.create`. */
  source: z.enum(["config", "runtime"]),
  status: AgentStatus,
  /** The main session, when it has one. */
  session: SessionRefText.optional(),
});

export const agentCreate = actionRef("agent.create", {
  description:
    "Create a persistent named agent with harness/role, system prompt, allowed Niwa hands, tool policy, and project.",
  input: AgentDefinition,
  output: z.object({ agent: AgentName, address: z.object({ kind: z.literal("agent"), id: AgentName }) }),
});

export const agentList = actionRef("agent.list", {
  description: "List configured and runtime-created agents with status and main session (default limit 20).",
  input: z.object({
    status: AgentStatus.optional().describe("Filter by agent status"),
    limit: z.number().int().min(1).max(100).optional().describe("Max agents per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(AgentItem),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const agentGet = actionRef("agent.get", {
  description:
    "Read an agent's status, main session, inbox queue count, project cwd, and attached sessions. Pass includeDefinition for full prompt, character, and hands.",
  input: z.object({
    agent: AgentName.describe("Agent name from agent.list"),
    includeDefinition: z.boolean().optional().describe("Include full prompt, character, hands, and tools"),
    section: z.enum(["definition", "hands", "attached"]).optional().describe("Paginate \"hands\" or \"attached\" separately"),
    limit: z.number().int().min(1).max(100).optional().describe("Max section items per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: AgentItem.extend({
    definition: z.union([AgentDefinition, AgentDefinitionSummary]),
    queued: z.number().int().nonnegative().optional(),
    attached: z.array(z.object({ session: SessionRefText, cwd: z.string() })).optional(),
    attachedCount: z.number().int().nonnegative().optional(),
    hands: z.array(z.string().min(1)).optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const agentReply = actionRef("agent.reply", {
  description: "Reply once to the sender of an agent inbox turn delivered to this session.",
  input: z.strictObject({
    turn: TurnId.describe("Turn id (msg-...) from the delivered inbox prompt"),
    text: z.string().min(1).describe("Reply text sent back to the turn's replyTo route"),
  }),
  output: z.object({ turn: TurnId }),
});

export const agentTell = actionRef("agent.tell", {
  description:
    "Send a message to an agent's inbox, waking its main session asynchronously without waiting for a reply.",
  input: z.object({
    agent: AgentName.describe("Target agent name"),
    text: z.string().min(1).describe("Message text queued as an inbox turn"),
    replyTo: ReplyRoute.optional().describe("Optional reply route (conversation or Telegram chat)"),
  }),
  output: z.object({ message: z.string().min(1) }),
});

export const agentNotify = actionRef("agent.notify", {
  description:
    "Deliver an informational fact turn to an agent's inbox without conveying owner authority.",
  input: z.object({
    agent: AgentName.describe("Target agent name"),
    text: z.string().min(1).describe("Fact statement queued for the agent"),
    source: z
      .object({ kind: z.literal("task"), task: z.string().min(1) })
      .optional()
      .describe("Optional fact provenance ({ kind, task })"),
  }),
  output: z.object({ turn: TurnId }),
});

export const agentAttach = actionRef("agent.attach", {
  description:
    "Attach a local native harness session to an agent for pause-time digest tracking. Pass includeBriefing for full briefing text.",
  input: z
    .object({
      agent: AgentName.optional().describe("Target agent name (defaults to host default agent)"),
      /** The harness installation the session belongs to. */
      harness: z.string().min(1).optional().describe("Harness installation id (or pass kind)"),
      /** The kind of harness, when the caller knows only that: the installation of that kind is found. */
      kind: z.string().min(1).optional().describe("Harness kind when installation id is unknown"),
      native: z.string().min(1).describe("Harness-native session id"),
      cwd: z.string().min(1).describe("Working directory of the native session"),
      /** The process of the harness the session runs in, when the caller knows it: its exit is a sign of the session's end. */
      pid: z.number().int().positive().optional().describe("Optional OS PID of the harness process"),
      includeBriefing: z.boolean().optional().describe("Include agent briefing text in response"),
    })
    .refine((input) => input.harness !== undefined || input.kind !== undefined, "the session needs its harness or its kind"),
  output: z.object({
    agent: AgentName,
    session: SessionRefText,
    replaced: AgentName.optional(),
    watching: z.boolean(),
    pending: z.literal(true).optional(),
    briefing: z.string().optional(),
    hint: z.string().optional(),
  }),
});

export const agentDetach = actionRef("agent.detach", {
  description: "Detach a native session from its agent and stop digest tracking.",
  input: z.object({ session: SessionRefText.describe("Session key as \"<harness> <native>\" or session id") }),
  output: z.object({ agent: AgentName.optional() }),
});

export const agentAttachment = actionRef("agent.attachment", {
  description: "Read which agent a native session is attached to and its last digested transcript locator.",
  input: z.object({ session: SessionRefText.describe("Session key as \"<harness> <native>\" or session id") }),
  output: z.object({ agent: AgentName.optional(), attachment: z.string().optional(), pending: z.literal(true).optional(), upto: z.string().min(1).optional() }),
});

/** Read and publish the next bounded part of the current attachment's transcript. */
export const agentDigestRead = actionRef("agent.digest.read", {
  description: "Read incremental transcript activity from an attached session and advance its agent digest cursor.",
  input: z.object({
    session: SessionRefText.describe("Attached session key"),
    attachment: z.string().describe("Attachment id guard from agent.attachment"),
    from: z.string().optional().describe("Expected starting transcript locator"),
    pending: z.boolean().optional().describe("Whether a digest pass is already marked pending"),
    ended: z.boolean().describe("Whether the attached session has ended"),
  }),
  output: z.object({ more: z.boolean(), stale: z.literal(true).optional(), upto: z.string().optional() }),
});

export const agentBriefing = actionRef("agent.briefing", {
  description:
    "Build an agent's current briefing across inbox turns, open tasks, pending questions, and plugin sections (default budget 2000 tokens).",
  input: z.object({
    agent: AgentName.describe("Agent name"),
    budget: z
      .number()
      .int()
      .min(256)
      .max(8_000)
      .optional()
      .describe("Max briefing budget in tokens (default 2000, max 8000)"),
    cursor: z.string().min(1).max(2048).optional().describe("Continuation cursor when briefing exceeds budget"),
  }),
  output: z.object({
    text: z.string(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const agentBounds = actionRef("agent.bounds", {
  description:
    "Read an agent's permission bounds: allowed Niwa actions (hands), harness tool policy, project, and active grant rules.",
  input: z.object({ agent: AgentName.describe("Agent name") }),
  output: z.object({
    agent: AgentName,
    hands: z.array(z.string()),
    tools: AgentTools,
    project: AgentProject.optional(),
    harness: z.string().optional(),
    role: z.string().optional(),
    /** The rules of the main session's grant, when it has a session. */
    grant: z.array(z.string()).optional(),
  }),
});
