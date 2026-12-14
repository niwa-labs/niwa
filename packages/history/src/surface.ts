/**
 * Surface source, glance slice, and UI module manifest for `@niwa-labs/history`.
 *
 * Pure server module (zero React or UI SDK imports):
 * - Exposes `history.index.source` keyed by `"index"`, reading `HistoryStore.activeWatches()`,
 *   `HistoryIndex.stats()`, and `getAccelerators()` health.
 * - Invalidates on `history.*`, `session.started`, and `session.ended`.
 * - Enforces auth-before-count and watch-path redaction for `publicLine` and `model` audiences.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { HistoryAcceleratorOffer, HistoryStorageDescriptor } from "@niwa-labs/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Batch,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import { descriptorOfGroup, type HistoryIndex, type HistoryIndexStats } from "./index-db.ts";
import { groupReadableBindings, type ReadingBinding } from "./read.ts";
import { historyList, historySearch } from "./records.ts";
import type { HistoryStore } from "./store.ts";

export interface HistoryAcceleratorHealth {
  readonly id: string;
  readonly status: "healthy" | "degraded" | "idle";
  readonly coveredGroups: number;
  readonly totalGroups: number;
}

export interface HistoryIndexSurfaceRow {
  readonly id: "index";
  readonly open: boolean;
  readonly cachedSessions: number;
  readonly indexedSessions: number;
  readonly activeWatchCount: number;
  readonly watchDirectories: readonly string[];
  readonly harnesses: readonly string[];
  readonly accelerators: readonly HistoryAcceleratorHealth[];
}

export interface HistoryIndexSafeRow {
  readonly id: "index";
  readonly open: boolean;
  readonly cachedSessions: number;
  readonly indexedSessions: number;
  readonly activeWatchCount: number;
  /** Omitted for `publicLine` and `model` audiences. */
  readonly watchDirectories?: readonly string[];
  readonly watchDirectoryCount: number;
  readonly harnesses: readonly string[];
  readonly accelerators: readonly HistoryAcceleratorHealth[];
  readonly redacted: boolean;
}

export interface HistorySurfaceDeps {
  readonly store: HistoryStore;
  readonly getIndex: () => Pick<HistoryIndex, "stats"> | undefined;
  readonly getAccelerators: () => readonly HistoryAcceleratorOffer[];
  readonly bindings?: readonly ReadingBinding[];
  /** Optional explicit watch directories override (defaults to readable storage group roots). */
  readonly watchDirectories?: readonly string[];
}

function isHistoryInvalidatingRecord(type: string): boolean {
  return type.startsWith("history.") || type === "session.started" || type === "session.ended";
}

function canViewHistory(auth: ReadContext): boolean {
  return auth.isOwner || auth.canCall(historySearch.name) || auth.canCall(historyList.name);
}

function shouldRedactWatchPaths(auth: ReadContext): boolean {
  return auth.audience === "publicLine" || auth.audience === "model";
}

function storageDescriptorsOf(bindings: readonly ReadingBinding[] | undefined): readonly HistoryStorageDescriptor[] {
  if (bindings === undefined || bindings.length === 0) return [];
  return groupReadableBindings(bindings).map(descriptorOfGroup);
}

async function probeAccelerators(
  accelerators: readonly HistoryAcceleratorOffer[],
  groups: readonly HistoryStorageDescriptor[],
): Promise<HistoryAcceleratorHealth[]> {
  return await Promise.all(
    accelerators.map(async (acc): Promise<HistoryAcceleratorHealth> => {
      try {
        const cov = await acc.coverage(groups);
        const coveredGroups = cov.groups.size;
        const status: HistoryAcceleratorHealth["status"] =
          coveredGroups > 0 ? "healthy" : groups.length === 0 ? "idle" : "degraded";
        return {
          id: acc.id,
          status,
          coveredGroups,
          totalGroups: groups.length,
        };
      } catch {
        return {
          id: acc.id,
          status: "degraded",
          coveredGroups: 0,
          totalGroups: groups.length,
        };
      }
    }),
  );
}

function formatAcceleratorSummary(accelerators: readonly HistoryAcceleratorHealth[]): string {
  if (accelerators.length === 0) return "FTS5";
  return accelerators
    .map((acc) => {
      if (acc.status === "healthy") return `${acc.id}: ok (${String(acc.coveredGroups)}/${String(acc.totalGroups)})`;
      if (acc.status === "idle") return `${acc.id}: ожидание`;
      return `${acc.id}: деградация`;
    })
    .join(", ");
}

/** Build the history index `Source`, `history.index` slice, and `history` UI module manifest. */
export function createHistorySurface(deps: HistorySurfaceDeps): {
  readonly source: Source<string, HistoryIndexSurfaceRow, HistoryIndexSafeRow>;
  readonly slices: readonly SliceSpec<HistoryIndexSafeRow>[];
  readonly uiModule: UiModule;
} {
  const buildBatch = (at: { readonly seq: number; readonly at: number }):
    | Batch<HistoryIndexSurfaceRow>
    | Promise<Batch<HistoryIndexSurfaceRow>> => {
    const watches = deps.store.activeWatches();
    const index = deps.getIndex();
    const stats: HistoryIndexStats = index?.stats() ?? { cachedSessions: 0, indexedSessions: 0, open: false };
    const groups = storageDescriptorsOf(deps.bindings);
    const watchDirectories =
      deps.watchDirectories !== undefined
        ? [...new Set(deps.watchDirectories.filter((d) => d.length > 0))]
        : [...new Set(groups.map((g) => g.root).filter((r) => r.length > 0))];
    const harnesses = [
      ...new Set([
        ...groups.flatMap((g) => g.harnesses),
        ...watches.map((w) => w.session.harness),
      ]),
    ].sort();
    const accelerators = deps.getAccelerators();

    const finish = (accHealth: readonly HistoryAcceleratorHealth[]): Batch<HistoryIndexSurfaceRow> => {
      const row: HistoryIndexSurfaceRow = {
        id: "index",
        open: stats.open,
        cachedSessions: stats.cachedSessions,
        indexedSessions: stats.indexedSessions,
        activeWatchCount: watches.length,
        watchDirectories,
        harnesses,
        accelerators: accHealth,
      };
      return {
        rows: [row],
        rev: `history-index:${String(at.seq)}:${String(stats.indexedSessions)}:${String(watches.length)}`,
        observedAt: at.at,
      };
    };

    if (accelerators.length === 0) {
      return finish([]);
    }
    return probeAccelerators(accelerators, groups).then(finish);
  };

  const source = defineSource<string, HistoryIndexSurfaceRow, HistoryIndexSafeRow>({
    id: "history.index.source",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      for (const record of commit.records) {
        if (isHistoryInvalidatingRecord(record.type)) {
          return [{ kind: "keys", keys: ["index"] }];
        }
      }
      return [];
    },
    snapshot(_partition, at) {
      return buildBatch(at);
    },
    lookup(keys, at) {
      if (!keys.includes("index")) {
        return { rows: [], rev: `history-index:${String(at.seq)}`, observedAt: at.at };
      }
      return buildBatch(at);
    },
    visible(auth: ReadContext, row: HistoryIndexSurfaceRow): HistoryIndexSafeRow | null {
      if (!canViewHistory(auth)) return null;
      if (shouldRedactWatchPaths(auth)) {
        const { watchDirectories: _omitted, ...safe } = row;
        return {
          ...safe,
          watchDirectoryCount: row.watchDirectories.length,
          redacted: true,
        };
      }
      return {
        ...row,
        watchDirectoryCount: row.watchDirectories.length,
        redacted: false,
      };
    },
  });

  const indexSlice = defineSlice<HistoryIndexSafeRow>({
    id: "history.index",
    source,
    title: "Индекс истории",
    more: target.screen("history.search"),
    scopeMode: "any",
    project(row): Item {
      const hasDegraded = row.accelerators.some((a) => a.status === "degraded");
      const severity = !row.open || hasDegraded ? "notice" : row.indexedSessions > 0 || row.activeWatchCount > 0 ? "info" : "quiet";

      const measures: Measure[] = [
        {
          kind: "count",
          value: row.indexedSessions,
          ...(row.cachedSessions > 0 ? { total: row.cachedSessions } : {}),
          label: "indexed",
        },
        {
          kind: "count",
          value: row.watchDirectoryCount,
          label: "dirs",
        },
      ];
      if (row.activeWatchCount > 0) {
        measures.push({ kind: "count", value: row.activeWatchCount, label: "watching" });
      }

      const accSummary = formatAcceleratorSummary(row.accelerators);
      const subtitleParts: string[] = [accSummary];
      if (row.activeWatchCount > 0) {
        subtitleParts.push(`наблюдений: ${String(row.activeWatchCount)}`);
      }
      if (!row.redacted && row.watchDirectories !== undefined && row.watchDirectories.length > 0) {
        const preview = row.watchDirectories.slice(0, 3).join(", ");
        const extra = row.watchDirectories.length > 3 ? ` (+${String(row.watchDirectories.length - 3)})` : "";
        subtitleParts.push(`каталоги: ${preview}${extra}`);
      } else if (row.watchDirectoryCount > 0) {
        subtitleParts.push(`каталогов: ${String(row.watchDirectoryCount)}`);
      }

      return {
        id: "history/index",
        subject: { kind: "history", id: "index" },
        severity,
        short: `История · ${String(row.indexedSessions)} инд. · ${accSummary}`,
        title: row.open ? `Индекс истории · ${accSummary}` : "Индекс истории недоступен",
        subtitle: subtitleParts.join(" · "),
        origin: "system",
        measures,
        open: target.screen("history.search"),
        commands: [historySearch.name, historyList.name],
      };
    },
  });

  return {
    source,
    slices: [indexSlice],
    uiModule: historyUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/history`. */
export function historyUiModule(): UiModule {
  return defineUiModule({
    id: "history",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "history.search",
        title: "Поиск по истории",
        params: z.object({
          query: z.string().optional(),
          harness: z.string().optional(),
          cwd: z.string().optional(),
          cursor: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [historySearch.name, historyList.name],
        description: "Полнотекстовый поиск по транскриптам и список локальных сессий",
      },
    ],
  });
}
