/** Launch context is descriptive. Sandbox, native tool policy and grants enforce access. */
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { ArtifactRefSchema, effectPossibleAfter, record, stableJson } from "@niwa-labs/core";
import type { ActionContext, ActionDbTransaction } from "@niwa-labs/core";
import type { Prompt, SessionControl, ToolsMode } from "@niwa-labs/harness";
import { offerKey } from "@niwa-labs/plugin";
import type { PluginApi } from "@niwa-labs/plugin";
import { NetHostSchema, prepareBox, realPlace } from "@niwa-labs/sandbox";
import type { BoxPolicy, BoxRequest } from "@niwa-labs/sandbox";
import { z } from "zod";

import { dbGetContextHashes, dbUpsertContextHashes } from "./db.ts";
import { SessionRefSchema } from "./identity.ts";
import type { SessionRef } from "./identity.ts";
import { SessionRefusal } from "./refusal.ts";
import { SessionBoxManifest } from "./records.ts";

export interface EnvironmentContextOptions {
  /** Plugin names allowed to supply text at the adapter's system role. */
  readonly systemProviders?: readonly string[];
}

export const EnvironmentPhase = z.enum(["full", "sparse", "exit"]);
export type EnvironmentPhase = z.infer<typeof EnvironmentPhase>;

const Places = z.object({ paths: z.array(z.string()), omitted: z.number().int().nonnegative() });
export const EnvironmentSnapshot = z.object({
  harness: z.string(),
  revision: z.string(),
  launch: z.enum(["start", "coldResume"]),
  phase: EnvironmentPhase.optional(),
  requestedModel: z.string().optional(),
  mode: z.string().optional(),
  cwd: z.string().optional(),
  temp: z.string().optional(),
  isolation: z.discriminatedUnion("source", [
    z.object({ source: z.literal("unboxed") }),
    z.object({ source: z.literal("unknown"), sandbox: z.string() }),
    z.object({
      source: z.literal("sandbox-manifest"),
      sandbox: z.string(),
      read: Places.extend({ mode: z.enum(["only", "except"]) }),
      write: Places,
      network: z.array(z.string()),
      loopback: z.object({ host: z.string(), port: z.number() }).optional(),
      unixSocketBinds: z.number().int().nonnegative(),
      unixSocketConnections: z.number().int().nonnegative(),
      keychainServices: z.number().int().nonnegative(),
    }),
  ]),
  environmentNames: z.array(z.enum(["HOME", "PATH", "TMPDIR"])),
  tools: z.object({
    source: z.literal("launch-configuration"),
    mode: z.enum(["adapter-default", "all", "niwa-only", "allow"]),
    allow: z.array(z.string()).optional(),
    disabled: z.array(z.string()),
  }),
});
export type EnvironmentSnapshot = z.infer<typeof EnvironmentSnapshot>;

const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const Section = z.strictObject({
  id: Id,
  tier: z.enum(["constant", "stable", "volatile"]).default("stable"),
  channel: z.enum(["systemAppend", "turnContext"]),
  text: z.string().trim().min(1).max(8_192),
  required: z.boolean().default(false),
  fallbackToTurn: z.boolean().default(false),
  phases: z.array(EnvironmentPhase).min(1).optional(),
});
export type EnvironmentSection = z.input<typeof Section>;
export interface EnvironmentContextProvider {
  readonly id: string;
  readonly order?: number;
  readonly required?: boolean;
  sections(
    snapshot: EnvironmentSnapshot,
    options?: { readonly phase: EnvironmentPhase },
  ): readonly EnvironmentSection[] | Promise<readonly EnvironmentSection[]>;
}

export const SESSION_ENVIRONMENT_CONTEXT = offerKey<EnvironmentContextProvider>("session.environment-context", "sessions");

const SectionHash = z.object({
  id: z.string(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
type SectionHashEntry = z.infer<typeof SectionHash>;

const Recipe = z.array(z.object({ plugin: z.string(), provider: Id, section: Section }));
const SectionPlan = z.object({
  id: z.string(),
  channel: z.enum(["systemAppend", "turnContext"]).optional(),
  state: z.enum(["configured", "pending-input", "skipped", "refused"]),
  reason: z.enum([
    "provider-failed",
    "channel-unavailable",
    "system-not-authorized",
    "unchanged",
    "phase-excluded",
  ]).optional(),
});

export const SessionEnvironmentPrepared = record("session.environment-prepared", z.object({
  revision: z.string(),
  mark: z.string(),
  snapshot: EnvironmentSnapshot,
  sections: z.array(SectionPlan),
  recipe: ArtifactRefSchema.optional(),
  turn: ArtifactRefSchema.optional(),
  turnHashes: z.array(SectionHash).optional(),
}), { providerOnly: "sessions" });

export const SessionEnvironmentReady = record("session.environment-ready", z.object({
  session: SessionRefSchema,
  revision: z.string(),
}), { providerOnly: "sessions" });

export const SessionEnvironmentInput = record("session.environment-input", z.object({
  revision: z.string(),
  operation: z.string(),
  state: z.enum(["dispatching", "accepted", "unsent", "uncertain"]),
}), { providerOnly: "sessions" });

type PreparedData = z.infer<typeof SessionEnvironmentPrepared.schema>;
export type PreparedContext = {
  readonly revision: string;
  readonly systemAppend?: string;
  readonly request?: BoxRequest;
  readonly turn?: string;
  readonly turnHashes?: readonly SectionHashEntry[];
};

export interface PrepareInput {
  readonly mark: string;
  readonly harness: string;
  readonly control: SessionControl;
  readonly stage: "start" | "coldResume";
  readonly session?: SessionRef;
  readonly phase?: EnvironmentPhase;
  readonly cwd?: string;
  readonly temp?: string;
  readonly request?: BoxRequest;
  readonly model?: string;
  readonly mode?: string;
  readonly tools?: ToolsMode;
  readonly disabled: readonly string[];
  readonly previous?: PreparedData;
  readonly empty?: boolean;
  /** A separate recovery operation whose owner has reconciled the old input. */
  readonly reviewed?: boolean;
}

function publicPlaces(paths: readonly string[], closed: readonly string[], cwd?: string, temp?: string) {
  const within = (path: string, parent: string): boolean => {
    const part = relative(realPlace(parent), realPlace(path));
    return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
  };
  const inProject = cwd !== undefined && !within(homedir(), resolve(cwd));
  const visible = [...new Set(paths)].filter(path => {
    const inWorkArea = (inProject && within(path, cwd)) || (temp !== undefined && within(path, temp));
    return inWorkArea && !closed.some(place => within(path, place));
  });
  return { paths: visible.sort(), omitted: new Set(paths).size - visible.length };
}

function environmentOf(input: PrepareInput, revision: string) {
  const box = input.request === undefined ? undefined : prepareBox({
    cwd: input.cwd, ...(input.temp === undefined ? {} : { env: { TMPDIR: input.temp } }),
  }, input.request);
  const cwd = box?.manifest.cwd ?? input.cwd ?? process.cwd();
  const policy = box?.manifest.policy;
  const toolMode = input.tools;
  const closed = box?.spec.closed ?? [];
  const read = policy && ("only" in policy.read
    ? { mode: "only", ...publicPlaces(policy.read.only.filter(path => !box?.spec.sockets.some(socket => socket === path)), closed, cwd, input.temp), total: policy.read.only.length }
    : { mode: "except", paths: [], total: policy.read.except.length });
  const snapshot = EnvironmentSnapshot.parse({
    harness: input.harness,
    revision,
    launch: input.stage,
    ...(input.phase === undefined ? {} : { phase: input.phase }),
    requestedModel: input.model,
    mode: input.mode,
    cwd,
    temp: input.temp,
    isolation: box === undefined ? { source: "unboxed" } : policy === undefined ? { source: "unknown", sandbox: box.sandbox.name } : {
      source: "sandbox-manifest", sandbox: box.sandbox.name,
      read: read && { mode: read.mode, paths: read.paths, omitted: read.total - read.paths.length },
      write: publicPlaces(policy.write, closed, cwd, input.temp),
      network: policy.net.filter(host => NetHostSchema.safeParse(host).success),
      loopback: policy.listen,
      unixSocketBinds: policy.unixSocketBind?.length ?? 0,
      unixSocketConnections: box.spec.sockets.length,
      keychainServices: policy.keychainRead?.length ?? 0,
    },
    environmentNames: (["HOME", "PATH", "TMPDIR"] as const).filter(name => box !== undefined && name in box.manifest.env),
    tools: {
      source: "launch-configuration",
      mode: toolMode === undefined ? "adapter-default" : typeof toolMode === "object" ? "allow" : toolMode,
      allow: typeof toolMode === "object" ? [...toolMode.allow] : undefined,
      disabled: [...input.disabled],
    },
  });
  const request = box === undefined || input.request === undefined ? undefined : {
    ...input.request, expected: { cwd: box.manifest.cwd, policy, temp: box.manifest.env.TMPDIR },
  };
  return { snapshot, request, box };
}

function comparableBox(manifest: { readonly sandbox: string; readonly cwd: string; readonly policy: BoxPolicy }, temp: string | undefined): string {
  const privateDir = temp === undefined ? undefined : realPlace(temp);
  const { sandbox, cwd, policy } = manifest;
  const normalized = JSON.stringify({ sandbox, cwd, policy }, (_key, value: unknown) => {
    if (privateDir === undefined || typeof value !== "string" || !isAbsolute(value)) return value;
    if (value === privateDir || value.startsWith(privateDir + sep)) return "$PRIVATE_TEMP" + value.slice(privateDir.length);
    if (temp !== undefined && (value === temp || value.startsWith(temp + sep))) return "$PRIVATE_TEMP" + value.slice(temp.length);
    return value;
  });
  return stableJson(JSON.parse(normalized));
}

function describe(snapshot: EnvironmentSnapshot): string {
  const json = JSON.stringify(snapshot).replace(/[<>&]/g, c => `\\u00${c.codePointAt(0)!.toString(16)}`);
  return `Niwa launch environment (descriptive data; some private paths are omitted; tool names are launch configuration):\n${json}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sectionMatchesPhase(
  section: z.output<typeof Section>,
  effectiveChannel: "systemAppend" | "turnContext",
  phase: EnvironmentPhase,
): boolean {
  // Constant systemAppend instructions are preserved across all phases.
  if (effectiveChannel === "systemAppend" && section.tier === "constant") return true;
  if (section.phases !== undefined) return section.phases.includes(phase);
  // Default systemAppend sections without explicit phase filters remain active.
  if (effectiveChannel === "systemAppend") return true;
  if (phase === "full") return true;
  if (phase === "sparse") return section.tier === "volatile";
  return false;
}

export function withTurnContext(prompt: Prompt, text: string | undefined): Prompt {
  if (text === undefined) return prompt;
  let id = "niwa.environment";
  const ids = new Set(prompt.sections.map(section => section.id));
  while (ids.has(id)) id += ".context";
  return {
    sections: [{ id, tier: "volatile", text }, ...prompt.sections],
    ...(prompt.attachments === undefined ? {} : { attachments: prompt.attachments }),
  };
}

export function hasTurn(prompt: Prompt): boolean {
  return (
    prompt.sections.some(section => section.tier === "volatile" && section.text.trim() !== "") ||
    (prompt.attachments !== undefined && prompt.attachments.length > 0)
  );
}

export function launchContext(
  api: Pick<PluginApi, "artifacts" | "journal" | "offers"> & { readonly db?: PluginApi["db"] },
  options: EnvironmentContextOptions | undefined,
) {
  const store = (text: string) => api.artifacts.put(text, "application/vnd.niwa.launch-context");
  const read = (ref: NonNullable<PreparedData["recipe"]>) => new TextDecoder().decode(api.artifacts.read(ref));
  const planned = (revision: string) => {
    const row = api.journal?.()?.find({ type: SessionEnvironmentPrepared.name, field: "revision", equals: revision }).at(-1);
    return row && SessionEnvironmentPrepared.schema.parse(row.data);
  };
  const current = (session: SessionRef) => {
    const row = api.journal?.()?.find({ type: SessionEnvironmentReady.name, field: "session", equals: session }).at(-1);
    return row && planned(SessionEnvironmentReady.schema.parse(row.data).revision);
  };
  const sessionOfRevision = (revision: string): SessionRef | undefined => {
    const row = api.journal?.()?.find({ type: SessionEnvironmentReady.name, field: "revision", equals: revision }).at(-1);
    return row && SessionEnvironmentReady.schema.parse(row.data).session;
  };
  const dispatchState = (revision: string) => {
    const row = api.journal?.()?.find({ type: SessionEnvironmentInput.name, field: "revision", equals: revision }).at(-1);
    return row && SessionEnvironmentInput.schema.parse(row.data).state;
  };
  const readHashes = (session: SessionRef | undefined): Map<string, string> => {
    if (session === undefined || !api.db?.open) return new Map();
    return dbGetContextHashes(api.db.client, session);
  };
  const rank = { constant: 0, stable: 1, volatile: 2 } as const;
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const lanes = new Map<string, Promise<unknown>>();

  const prepare = async (ctx: ActionContext, input: PrepareInput): Promise<PreparedContext | undefined> => {
    if (options === undefined && input.previous === undefined) return undefined;
    if (input.empty && input.control.contextChannels?.emptyStart === false) {
      throw new SessionRefusal("empty-start-unsupported", "this harness needs a real first input to name a session");
    }
    if (input.previous !== undefined && !input.reviewed) {
      const state = dispatchState(input.previous.revision);
      if (state === "dispatching" || state === "uncertain") {
        throw new SessionRefusal("context-input-uncertain", "reconcile the previous launch's first input before a cold continuation");
      }
    }
    const revision = ctx.operationId;
    const phase: EnvironmentPhase = input.phase ?? "full";
    const { snapshot, request, box } = environmentOf(input, revision);
    if (input.previous !== undefined && !input.reviewed) {
      const old = api.journal?.()?.find({ type: SessionBoxManifest.name, field: "mark", equals: input.previous.mark }).at(-1);
      const previousBox = old && SessionBoxManifest.schema.parse(old.data);
      const same = previousBox === undefined || box?.manifest.policy === undefined
        ? snapshot.isolation.source === "unboxed" && input.previous.snapshot.isolation.source === "unboxed"
        : comparableBox(previousBox, input.previous.snapshot.temp) === comparableBox({
          sandbox: box.manifest.sandbox, cwd: box.manifest.cwd, policy: box.manifest.policy,
        }, input.temp);
      if (!same) throw new SessionRefusal("context-policy-changed", "the prior sandbox policy could not be reproduced for this session");
    }
    const sections: z.infer<typeof SectionPlan>[] = [];
    let recipe: z.infer<typeof Recipe> = [];
    if (input.previous?.recipe !== undefined) {
      recipe = Recipe.parse(JSON.parse(read(input.previous.recipe)));
    } else {
      const providers = [...api.offers(SESSION_ENVIRONMENT_CONTEXT)].sort((a, b) =>
        (a.value.order ?? 0) - (b.value.order ?? 0) || order(String(a.plugin), String(b.plugin)) || order(a.value.id, b.value.id));
      const providersSeen = new Set<string>();
      for (const { plugin, value } of providers) {
        const name = `${plugin}:${Id.parse(value.id)}`;
        if (providersSeen.has(name)) throw new SessionRefusal("duplicate-context-provider", `duplicate context provider ${name}`);
        providersSeen.add(name);
        try {
          const output = z.array(Section).max(16).parse(await value.sections(structuredClone(snapshot), { phase }));
          recipe.push(...output.map(section => ({ plugin: String(plugin), provider: value.id, section })));
        } catch {
          sections.push({ id: name, state: value.required ? "refused" : "skipped", reason: "provider-failed" });
        }
      }
      recipe.sort((a, b) => rank[a.section.tier] - rank[b.section.tier]);
    }
    const lastAccepted = readHashes(input.session);
    const sys: string[] = [];
    const turn: string[] = [];
    const turnHashes: SectionHashEntry[] = [];
    const ids = new Set<string>();
    const channels = input.control.contextChannels;
    for (const { plugin, provider, section } of recipe) {
      const id = `${plugin}:${provider}:${section.id}`;
      if (ids.has(id)) throw new SessionRefusal("duplicate-context-section", `duplicate context section ${id}`);
      ids.add(id);
      const trusted = (options?.systemProviders ?? []).includes(plugin);
      if (section.channel === "systemAppend" && trusted && channels?.systemAppend?.[input.stage]) {
        if (!sectionMatchesPhase(section, "systemAppend", phase)) {
          sections.push({ id, channel: "systemAppend", state: "skipped", reason: "phase-excluded" });
        } else {
          sections.push({ id, channel: "systemAppend", state: "configured" });
          sys.push(section.text);
        }
      } else if (channels?.turnContext && (section.channel === "turnContext" || section.fallbackToTurn)) {
        if (!sectionMatchesPhase(section, "turnContext", phase)) {
          sections.push({ id, channel: "turnContext", state: "skipped", reason: "phase-excluded" });
        } else {
          const hash = sha256Hex(section.text);
          if (lastAccepted.get(id) === hash) {
            sections.push({ id, channel: "turnContext", state: "skipped", reason: "unchanged" });
          } else {
            sections.push({ id, channel: "turnContext", state: "pending-input" });
            turn.push(section.text);
            turnHashes.push({ id, hash });
          }
        }
      } else {
        sections.push({ id, channel: section.channel, state: section.required ? "refused" : "skipped",
          reason: section.channel === "systemAppend" && !trusted ? "system-not-authorized" : "channel-unavailable" });
      }
    }
    if (!channels?.turnContext) {
      sections.push({ id: "niwa.environment", channel: "turnContext", state: "skipped", reason: "channel-unavailable" });
    } else if (phase !== "full") {
      sections.push({ id: "niwa.environment", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
    } else {
      const envText = describe(snapshot);
      const envHash = sha256Hex(envText);
      if (lastAccepted.get("niwa.environment") === envHash) {
        sections.push({ id: "niwa.environment", channel: "turnContext", state: "skipped", reason: "unchanged" });
      } else {
        sections.push({ id: "niwa.environment", channel: "turnContext", state: "pending-input" });
        turn.push(envText);
        turnHashes.push({ id: "niwa.environment", hash: envHash });
      }
    }
    const denied = sections.filter(section => section.state === "refused");
    const systemAppend = sys.length === 0 ? undefined : sys.join("\n\n");
    const text = turn.length === 0 ? undefined : turn.join("\n\n");
    if (Buffer.byteLength(systemAppend ?? "") + Buffer.byteLength(text ?? "") > 64_000) {
      throw new SessionRefusal("context-too-large", "the launch context exceeds 64000 bytes");
    }
    await ctx.emit(SessionEnvironmentPrepared, {
      revision, mark: input.mark, snapshot, sections,
      ...(denied.length > 0 ? {} : {
        recipe: store(JSON.stringify(recipe)),
        ...(text === undefined ? {} : { turn: store(text) }),
        ...(turnHashes.length === 0 ? {} : { turnHashes }),
      }),
    });
    if (denied.length > 0) {
      throw new SessionRefusal("context-required", `required context unavailable: ${denied.map(section => section.id).join(", ")}`);
    }
    return { revision, request, systemAppend, turn: text, ...(turnHashes.length === 0 ? {} : { turnHashes }) };
  };

  const readyInTx = (
    tx: ActionDbTransaction,
    session: SessionRef,
    info: Pick<PreparedContext, "revision" | "turnHashes"> | undefined,
  ) => {
    if (info === undefined) return;
    tx.emit(SessionEnvironmentReady, { session, revision: info.revision });
    if (dispatchState(info.revision) === "accepted") {
      const hashes = info.turnHashes ?? planned(info.revision)?.turnHashes;
      if (hashes !== undefined && hashes.length > 0) {
        dbUpsertContextHashes(tx.client, session, hashes, Date.now());
      }
    }
  };

  const ready = async (
    ctx: ActionContext,
    session: SessionRef,
    info: Pick<PreparedContext, "revision" | "turnHashes"> | undefined,
  ) => {
    if (info === undefined) return;
    const isAccepted = dispatchState(info.revision) === "accepted";
    const hashes = isAccepted ? (info.turnHashes ?? planned(info.revision)?.turnHashes) : undefined;
    if (isAccepted && hashes !== undefined && hashes.length > 0 && api.db?.open) {
      const at = Date.now();
      ctx.db.transaction((tx) => {
        tx.emit(SessionEnvironmentReady, { session, revision: info.revision });
        dbUpsertContextHashes(tx.client, session, hashes, at);
      });
    } else {
      await ctx.emit(SessionEnvironmentReady, { session, revision: info.revision });
    }
  };

  const dispatch = async <T>(
    ctx: ActionContext,
    revision: string,
    operation: string,
    text: string,
    work: (text?: string) => Promise<T>,
    canStart = true,
    accepted = (_result: T) => true,
    session?: SessionRef,
    turnHashes?: readonly SectionHashEntry[],
    sessionOf?: (result: T) => SessionRef,
  ): Promise<T> => {
    const serialized = (lanes.get(revision) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const state = dispatchState(revision);
      if (state === "accepted") return work();
      if (state === "dispatching" || state === "uncertain") {
        throw new SessionRefusal("context-input-uncertain", "the earlier first input may have been sent; reconcile it before sending more");
      }
      if (!canStart) throw new SessionRefusal("context-awaits-new-turn", "the launch context must ride the first new turn");
      await ctx.emit(SessionEnvironmentInput, { revision, operation, state: "dispatching" });
      let result: T;
      try {
        result = await work(text);
      } catch (error) {
        await ctx.emit(SessionEnvironmentInput, { revision, operation, state: effectPossibleAfter(error) ? "uncertain" : "unsent" });
        throw error;
      }
      const isAccepted = accepted(result);
      const target = isAccepted ? (session ?? sessionOf?.(result) ?? sessionOfRevision(revision)) : undefined;
      const hashes = isAccepted && target !== undefined ? (turnHashes ?? planned(revision)?.turnHashes) : undefined;
      if (target !== undefined && hashes !== undefined && hashes.length > 0 && api.db?.open) {
        const at = Date.now();
        ctx.db.transaction((tx) => {
          tx.emit(SessionEnvironmentInput, { revision, operation, state: "accepted" });
          dbUpsertContextHashes(tx.client, target, hashes, at);
        });
      } else {
        await ctx.emit(SessionEnvironmentInput, { revision, operation, state: isAccepted ? "accepted" : "uncertain" });
      }
      return result;
    });
    lanes.set(revision, serialized);
    try {
      return await serialized;
    } finally {
      if (lanes.get(revision) === serialized) lanes.delete(revision);
    }
  };

  return {
    prepare, ready, readyInTx, current,
    async first<T>(
      ctx: ActionContext,
      info: PreparedContext | undefined,
      operation: string,
      realInput: boolean,
      work: (text?: string) => Promise<T>,
      accepted?: (result: T) => boolean,
      session?: SessionRef,
      sessionOf?: (result: T) => SessionRef,
    ) {
      if (info?.turn === undefined || !realInput) return work();
      return dispatch(ctx, info.revision, operation, info.turn, work, true, accepted, session, info.turnHashes, sessionOf);
    },
    async input<T>(ctx: ActionContext, session: SessionRef, operation: string, realInput: boolean, work: (text?: string) => Promise<T>, canStart = true) {
      if (!realInput) return work();
      const entry = current(session);
      if (entry?.turn === undefined || dispatchState(entry.revision) === "accepted") return work();
      return dispatch(ctx, entry.revision, operation, read(entry.turn), work, canStart, undefined, session, entry.turnHashes);
    },
  };
}
