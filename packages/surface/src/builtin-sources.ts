/**
 * Built-in `host.health` and `access.denials` sources/slices and `host` diagnostics UI module (§2.4).
 * Pure server code — zero React imports (UI entry lives under `./ui/index.tsx`).
 */

import { join } from "node:path";
import { z } from "zod";

import { CORE, CORE_TYPES, recordId, type RecordId, type StoredRecord } from "@niwa-labs/core";
import type { PluginApi } from "@niwa-labs/plugin";

import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type SliceSpec,
  type Source,
  type UiModule,
} from "./contract.ts";

export interface HostHealthRow {
  readonly id: "local";
  readonly status: "ok";
  readonly seq: number;
  readonly observedAt: number;
}

export interface AccessDenialRow {
  readonly id: string;
  readonly seq: number;
  readonly at: number;
  readonly principalKind: string;
  readonly principalId: string;
  readonly verb: string;
  readonly actionName: string;
  readonly reason: string;
}

const MAX_RECENT_DENIALS = 50;

function parseDenialRecord(rec: StoredRecord): AccessDenialRow | null {
  if (rec.type !== CORE.accessDecided) return null;
  const data = rec.data as {
    principal?: { kind?: string; id?: string };
    verb?: string;
    name?: string;
    outcome?: string;
    reason?: string;
  };
  if (data.outcome === "allowed") return null;
  return {
    id: String(rec.id),
    seq: Number(rec.seq),
    at: Number(rec.at),
    principalKind: data.principal?.kind ?? "unknown",
    principalId: data.principal?.id ?? "unknown",
    verb: data.verb ?? "call",
    actionName: data.name ?? "unknown",
    reason: data.reason ?? "denied",
  };
}

export function createBuiltinHostOffers(api: PluginApi): {
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
} {
  const hostHealthSource = defineSource<string, HostHealthRow>({
    id: "host.health",
    key: (row) => row.id,
    affected: () => [],
    snapshot: (_partition, at) => {
      const row: HostHealthRow = {
        id: "local",
        status: "ok",
        seq: at.seq,
        observedAt: at.at,
      };
      return { rows: [row], rev: `host:${String(at.seq)}`, observedAt: at.at };
    },
    lookup: (_keys, at) => {
      const row: HostHealthRow = {
        id: "local",
        status: "ok",
        seq: at.seq,
        observedAt: at.at,
      };
      return { rows: [row], rev: `host:${String(at.seq)}`, observedAt: at.at };
    },
    visible: (_auth, row) => row,
  });

  const hostHealthSlice = defineSlice<HostHealthRow>({
    id: "host.health",
    source: hostHealthSource,
    title: "Host health",
    scopeMode: "global",
    project: (row, ctx) => ({
      id: "host.health/local",
      subject: { kind: "host", id: "local" },
      severity: "quiet",
      short: "Host up",
      title: ctx.audience === "owner" ? `Host online (seq ${String(row.seq)})` : "Host online",
      origin: "system",
      measures: [{ kind: "count", value: row.seq, label: "seq" }],
      open: target.entity("host", "local"),
      commands: [],
    }),
  });

  const accessDenialsSource = defineSource<string, AccessDenialRow>({
    id: "access.denials",
    key: (row) => row.id,
    affected: (commit) => {
      const keys: string[] = [];
      for (const rec of commit.records) {
        if (rec.type === CORE.accessDecided) {
          keys.push(String(rec.id));
        }
      }
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    snapshot: (_partition, at) => {
      const journal = at.journal ?? api.journal?.();
      if (!journal) {
        return { rows: [], rev: "denials:0", observedAt: at.at };
      }
      const records = journal.tail({ types: [CORE_TYPES.accessDecided] }, MAX_RECENT_DENIALS);
      const rows = records
        .map(parseDenialRecord)
        .filter((r): r is AccessDenialRow => r !== null);
      return {
        rows,
        rev: `denials:${String(at.seq)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup: (keys, at) => {
      const journal = at.journal ?? api.journal?.();
      if (!journal) {
        return { rows: [], rev: "denials:0", observedAt: at.at };
      }
      const rows: AccessDenialRow[] = [];
      for (const id of keys) {
        try {
          const rec = journal.get(recordId(id) as RecordId);
          if (rec !== undefined) {
            const parsed = parseDenialRecord(rec);
            if (parsed !== null) rows.push(parsed);
          }
        } catch {
          // Ignore invalid record ids in lookup.
        }
      }
      return {
        rows,
        rev: `denials:${String(at.seq)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    // Strictly authorize: owner sees all denials; another principal sees ONLY its own denials!
    visible: (auth, row) => {
      if (auth.audience === "publicLine") return null;
      if (auth.isOwner) return row;
      if (
        auth.principal.kind === row.principalKind &&
        String(auth.principal.id) === row.principalId
      ) {
        return row;
      }
      return null;
    },
  });

  const accessDenialsSlice = defineSlice<AccessDenialRow>({
    id: "access.denials",
    source: accessDenialsSource,
    title: "Access denials",
    scopeMode: "global",
    project: (row) => ({
      id: `access.denials/${row.id}`,
      subject: { kind: "denial", id: row.id },
      severity: "notice",
      short: `Denied ${row.actionName}`,
      title: `${row.principalKind}:${row.principalId} denied ${row.verb}:${row.actionName}`,
      subtitle: row.reason,
      origin: "system",
      measures: [{ kind: "time", at: row.at, meaning: "since" }],
      open: target.screen("host.access", { record: row.id }),
      commands: [],
      sortAt: row.at,
    }),
  });

  const uiModule = defineUiModule({
    id: "host",
    entry: join(import.meta.dir, "ui", "index.tsx"),
    screens: [
      {
        id: "host.diagnostics",
        title: "Host diagnostics",
        description: "Host status, plugin diagnostics, and health",
        params: z.object({ plugin: z.string().optional() }),
        owns: "host",
        layouts: ["full", "pane"],
        commands: ["niwa.host.status"],
      },
      {
        id: "host.journal",
        title: "Journal",
        description: "Inspect committed journal records and causal traces",
        params: z.object({
          type: z.string().optional(),
          record: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["niwa.records.search", "niwa.records.read", "niwa.trace"],
      },
      {
        id: "host.access",
        title: "Access & grants",
        description: "Inspect grants, profiles, emergency switch, and recent denials",
        params: z.object({ record: z.string().optional() }),
        layouts: ["full", "pane"],
        commands: ["access.profile.get", "access.explain"],
      },
    ],
  });

  return {
    sources: [hostHealthSource, accessDenialsSource],
    slices: [hostHealthSlice, accessDenialsSlice],
    uiModule,
  };
}
