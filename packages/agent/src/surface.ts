/**
 * Surface source, glance slice, and UI module manifest for `@niwa-labs/agent`.
 *
 * Pure server module (zero React or UI SDK imports):
 * - Exposes `agents.source` keyed by agent name with keyed `affected(commit)` on `agent.*` and `session.*`.
 * - Enforces auth-before-count and personal-detail redaction for `publicLine` in `visible(auth, row)`.
 * - Projects `agents.roster` slice with status/backlog/failed-turn severity and waiting/attached measures.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import {
  AgentStatus,
  agentBriefing,
  agentCreate,
  agentDetach,
  agentList,
  agentTell,
  type AgentDefinition,
} from "./records.ts";
import type { AgentStore } from "./store.ts";

export interface DefinedAgentEntry {
  readonly definition: AgentDefinition;
  readonly source: "config" | "runtime";
}

export interface AgentAttachmentSummary {
  readonly session: string;
  readonly cwd: string;
}

export interface AgentSurfaceRow {
  readonly name: string;
  readonly source: "config" | "runtime";
  readonly status: AgentStatus;
  readonly harness?: string;
  readonly role?: string;
  readonly model?: string;
  readonly projectCwd?: string;
  readonly direction?: string;
  readonly mainSession?: string;
  readonly mainSessionId?: string;
  readonly waitingCount: number;
  readonly failedCount: number;
  readonly lastFailureReason?: string;
  readonly attachmentCount: number;
  readonly attachments: readonly AgentAttachmentSummary[];
}

export interface AgentSafeRow {
  readonly name: string;
  readonly source: "config" | "runtime";
  readonly status: AgentStatus;
  readonly harness?: string;
  readonly role?: string;
  readonly model?: string;
  /** Omitted for `publicLine`. */
  readonly projectCwd?: string;
  /** Omitted for `publicLine`. */
  readonly direction?: string;
  /** Omitted for `publicLine`. */
  readonly mainSession?: string;
  /** Omitted for `publicLine`. */
  readonly mainSessionId?: string;
  readonly hasMainSession: boolean;
  readonly waitingCount: number;
  readonly failedCount: number;
  /** Omitted for `publicLine`. */
  readonly lastFailureReason?: string;
  readonly attachmentCount: number;
  /** Omitted for `publicLine`. */
  readonly attachments?: readonly AgentAttachmentSummary[];
  readonly redacted: boolean;
}

export interface AgentSurfaceDeps {
  readonly store: AgentStore;
  readonly defined: () => ReadonlyMap<string, DefinedAgentEntry>;
  readonly statusOf: (name: string) => AgentStatus;
}

const SESSION_ONLY_AGENT_RECORDS = new Set<string>([
  "agent.attachment.changing",
  "agent.digest.advanced",
]);

const STATUS_LABEL: Readonly<Record<AgentStatus, string>> = {
  working: "работает",
  asleep: "спит",
  new: "новый",
};

function canViewAgent(auth: ReadContext, row: AgentSurfaceRow, store: AgentStore): boolean {
  if (auth.isOwner) return true;
  if (auth.canCall(agentList.name)) return true;
  if ((auth.principal.kind as string) === "agent" && String(auth.principal.id) === row.name) return true;
  if (auth.principal.kind === "session") {
    const session = store.sessionByMark(String(auth.principal.id));
    if (session !== undefined && store.agentOfSession(session) === row.name) return true;
  }
  return false;
}

function previewFailure(reason: string): string {
  const line = reason.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length <= 80 ? line : `${line.slice(0, 79).trimEnd()}…`;
}

/** Build the agents `Source`, `agents.roster` slice, and `agent` UI module manifest. */
export function createAgentsSurface(deps: AgentSurfaceDeps): {
  readonly source: Source<string, AgentSurfaceRow, AgentSafeRow>;
  readonly slices: readonly SliceSpec<AgentSafeRow>[];
  readonly uiModule: UiModule;
} {
  const buildRow = (name: string, entry: DefinedAgentEntry): AgentSurfaceRow => {
    const { definition, source } = entry;
    const main = deps.store.mainOf(name);
    const waiting = deps.store.waitingOf(name);
    const failed = deps.store.failedOf(name);
    const attachments = deps.store.activeAttachmentsForAgent(name).map((att) => ({
      session: att.session,
      cwd: att.cwd,
    }));
    const lastFailureReason = failed[0]?.failedReason;
    return {
      name,
      source,
      status: deps.statusOf(name),
      ...(definition.harness === undefined ? {} : { harness: definition.harness }),
      ...(definition.role === undefined ? {} : { role: definition.role }),
      ...(definition.model === undefined ? {} : { model: definition.model }),
      ...(definition.project?.cwd === undefined ? {} : { projectCwd: definition.project.cwd }),
      ...(definition.project?.direction === undefined ? {} : { direction: definition.project.direction }),
      ...(main === undefined ? {} : { mainSession: main.session, mainSessionId: main.id }),
      waitingCount: waiting.length,
      failedCount: failed.length,
      ...(lastFailureReason === undefined ? {} : { lastFailureReason }),
      attachmentCount: attachments.length,
      attachments,
    };
  };

  const source = defineSource<string, AgentSurfaceRow, AgentSafeRow>({
    id: "agents.source",
    warmPartitions: ["default"],
    key: (row) => row.name,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let needsReset = false;

      for (const record of commit.records) {
        if (record.type.startsWith("agent.")) {
          const data = record.data as { readonly agent?: unknown; readonly session?: unknown } | undefined;
          if (typeof data?.agent === "string" && data.agent.length > 0) {
            keys.add(data.agent);
            continue;
          }
          if (SESSION_ONLY_AGENT_RECORDS.has(record.type) && typeof data?.session === "string" && data.session.length > 0) {
            const attached = deps.store.currentAttachment(data.session)?.agent;
            if (attached !== undefined) keys.add(attached);
            const owner = deps.store.agentOfSession(data.session);
            if (owner !== undefined) keys.add(owner);
            continue;
          }
          needsReset = true;
          continue;
        }

        if (record.type.startsWith("session.")) {
          const data = record.data as { readonly session?: unknown } | undefined;
          if (typeof data?.session === "string" && data.session.length > 0) {
            const owner = deps.store.agentOfSession(data.session);
            if (owner !== undefined) keys.add(owner);
            const attached = deps.store.currentAttachment(data.session)?.agent;
            if (attached !== undefined) keys.add(attached);
          }
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const rows: AgentSurfaceRow[] = [];
      for (const [name, entry] of deps.defined()) {
        rows.push(buildRow(name, entry));
      }
      return { rows, rev: `agents:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const all = deps.defined();
      const rows: AgentSurfaceRow[] = [];
      for (const key of keys) {
        const entry = all.get(key);
        if (entry !== undefined) {
          rows.push(buildRow(key, entry));
        }
      }
      return { rows, rev: `agents:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: AgentSurfaceRow): AgentSafeRow | null {
      if (!canViewAgent(auth, row, deps.store)) return null;
      const hasMainSession = row.mainSession !== undefined;
      if (auth.audience === "publicLine") {
        return {
          name: row.name,
          source: row.source,
          status: row.status,
          ...(row.harness === undefined ? {} : { harness: row.harness }),
          ...(row.role === undefined ? {} : { role: row.role }),
          hasMainSession,
          waitingCount: row.waitingCount,
          failedCount: row.failedCount,
          attachmentCount: row.attachmentCount,
          redacted: true,
        };
      }
      return {
        ...row,
        hasMainSession,
        redacted: false,
      };
    },
  });

  const rosterSlice = defineSlice<AgentSafeRow>({
    id: "agents.roster",
    source,
    title: "Агенты",
    more: target.screen("agents.roster"),
    scopeMode: "any",
    project(row): Item {
      const severity =
        row.failedCount > 0
          ? "act"
          : row.waitingCount > 0
            ? "notice"
            : row.status === "working"
              ? "info"
              : "quiet";

      const measures: Measure[] = [
        { kind: "count", value: row.waitingCount, label: "waiting" },
        { kind: "count", value: row.attachmentCount, label: "attached" },
      ];
      if (row.failedCount > 0) {
        measures.push({ kind: "count", value: row.failedCount, label: "failed" });
      }

      const subtitleParts: string[] = [];
      if (row.redacted) {
        subtitleParts.push(STATUS_LABEL[row.status]);
        if (row.failedCount > 0) subtitleParts.push(`ошибок: ${String(row.failedCount)}`);
        if (row.waitingCount > 0) subtitleParts.push(`в очереди: ${String(row.waitingCount)}`);
        if (row.attachmentCount > 0) subtitleParts.push(`привязок: ${String(row.attachmentCount)}`);
      } else {
        subtitleParts.push(STATUS_LABEL[row.status]);
        if (row.harness !== undefined) subtitleParts.push(row.harness);
        else if (row.role !== undefined) subtitleParts.push(`роль ${row.role}`);
        if (row.mainSession !== undefined) subtitleParts.push(row.mainSession);
        if (row.lastFailureReason !== undefined) {
          subtitleParts.push(`сбой: ${previewFailure(row.lastFailureReason)}`);
        }
        if (row.projectCwd !== undefined) subtitleParts.push(row.projectCwd);
      }

      return {
        id: `agent/${row.name}`,
        subject: { kind: "agent", id: row.name },
        severity,
        short: `${row.name} · ${STATUS_LABEL[row.status]}${
          row.failedCount > 0
            ? ` · !${String(row.failedCount)}`
            : row.waitingCount > 0
              ? ` · ${String(row.waitingCount)}`
              : ""
        }`,
        title: row.redacted
          ? `Агент ${row.name}`
          : row.direction !== undefined
            ? `${row.name} · ${row.direction}`
            : row.name,
        ...(subtitleParts.length === 0 ? {} : { subtitle: subtitleParts.join(" · ") }),
        origin: "agent",
        measures,
        open: target.entity("agent", row.name),
        commands: [agentTell.name, agentBriefing.name],
      };
    },
  });

  return {
    source,
    slices: [rosterSlice],
    uiModule: agentsUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/agent`. */
export function agentsUiModule(): UiModule {
  return defineUiModule({
    id: "agent",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "agents.roster",
        title: "Агенты",
        params: z.object({
          status: AgentStatus.optional(),
          cursor: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [agentCreate.name, agentTell.name],
        description: "Список постоянных агентов, их статус и активность",
      },
      {
        id: "agents.agent",
        title: "Агент",
        owns: "agent",
        params: z.object({
          id: z.string().min(1),
        }),
        layouts: ["full", "pane", "card"],
        commands: [agentTell.name, agentBriefing.name, agentDetach.name],
        description: "Статус, брифинг, привязки сессий, переписка и отправка сообщения агенту",
      },
    ],
  });
}
