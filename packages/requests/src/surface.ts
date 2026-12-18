/**
 * Surface sources, glance slices, and UI module manifest for `@niwa-labs/requests`.
 *
 * Pure server module (zero React imports):
 * - Owns canonical `decisionKey = "request:<id>"` so Rin, workflow, and swarm deduplicate
 *   the exact same underlying request without merging by text.
 * - Evaluates authorization and redaction strictly in `visible(auth, row)` before counting.
 * - Uses keyed invalidation on `request.created`, `request.answered`, `request.cancelled`,
 *   and `request.expired` commits.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { Address, Question } from "@niwa-labs/core";
import type { CallerBinding } from "@niwa-labs/plugin";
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
  type ResolvedScope,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import {
  REQUEST_ANSWER,
  REQUEST_ASK,
  REQUEST_CANCEL,
  REQUEST_GET,
  REQUEST_LIST,
  REQUEST_OPEN,
  REQUEST_RESOLVE,
} from "./actions.ts";
import {
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
  RequestId,
} from "./records.ts";
import { sameAddress, type Created } from "./state.ts";
import { displayTitleOf } from "./entity.ts";
import type { RequestStore } from "./store.ts";

/** Escalate open requests to `urgent` once within 10 minutes of their deadline. */
const URGENT_DEADLINE_WINDOW_MS = 10 * 60_000;

const REQUEST_RECORD_TYPES = new Set<string>([
  RequestCreated.name,
  RequestAnswered.name,
  RequestCancelledRecord.name,
  RequestExpiredRecord.name,
]);

/** Canonical decision deduplication key owned by `@niwa-labs/requests`. */
export function requestDecisionKey(id: string): string {
  return `request:${id}`;
}

export interface RequestSurfaceRow {
  readonly id: RequestId;
  readonly question: string;
  readonly kind: Question["kind"];
  readonly title: string;
  readonly to: Address;
  readonly from?: Address;
  readonly answerPolicy?: "owner-only";
  readonly deadline?: number;
}

export interface RequestSafeRow {
  readonly id: RequestId;
  readonly question: string;
  readonly kind: Question["kind"];
  readonly title: string;
  readonly to: Address;
  readonly from?: Address;
  readonly answerPolicy?: "owner-only";
  readonly deadline?: number;
  readonly redacted: boolean;
}

function rowFromCreated(created: Created): RequestSurfaceRow {
  return {
    id: created.id,
    question: created.question,
    kind: created.input.kind,
    title: displayTitleOf(created),
    to: created.to,
    ...(created.from === undefined ? {} : { from: created.from }),
    ...(created.answerPolicy === undefined ? {} : { answerPolicy: created.answerPolicy }),
    ...(created.deadline === undefined ? {} : { deadline: created.deadline }),
  };
}

function addressSummary(address: Address): string {
  switch (address.kind) {
    case "owner":
      return "Владелец";
    case "session":
      return `${address.harness} · ${address.id}`;
    default:
      return `${address.kind}:${address.id}`;
  }
}

function matchesRunAddress(address: Address | undefined, run: string): boolean {
  if (address === undefined) return false;
  if (address.kind === "client" && address.id === `run:${run}`) return true;
  if ("id" in address && address.id === run) return true;
  return false;
}

function matchesSessionAddress(address: Address | undefined, session: string): boolean {
  if (address === undefined || address.kind !== "session") return false;
  return address.id === session || `${address.harness} ${address.id}` === session;
}

function canViewRequest(auth: ReadContext, row: RequestSurfaceRow, bind: CallerBinding): boolean {
  if (auth.isOwner) return true;
  const hasReadGrant =
    auth.canCall(REQUEST_OPEN) ||
    auth.canCall(REQUEST_LIST) ||
    auth.canCall(REQUEST_GET, row.id);
  if (!hasReadGrant) return false;

  const callerAddress = bind(auth.caller);
  const isSender =
    (callerAddress !== undefined && row.from !== undefined && sameAddress(callerAddress, row.from)) ||
    (auth.principal.kind === "run" && matchesRunAddress(row.from, auth.principal.id));
  const isAddressee =
    callerAddress !== undefined && sameAddress(callerAddress, row.to);

  if (row.answerPolicy === "owner-only") {
    return isSender;
  }
  if (isAddressee || isSender) return true;
  if (auth.audience === "delegate" && auth.canCall(REQUEST_OPEN)) {
    return row.to.kind !== "owner" || auth.canCall(REQUEST_ANSWER);
  }
  return false;
}

function nextDeadlineChangeAt(deadline: number | undefined, now: number): number | undefined {
  if (deadline === undefined) return undefined;
  const urgentAt = deadline - URGENT_DEADLINE_WINDOW_MS;
  if (urgentAt > now) return urgentAt;
  if (deadline > now) return deadline;
  return undefined;
}

/** Build the requests `Source`, `requests.open` slice, and `requests` UI module manifest. */
export function createRequestsSurface(deps: {
  readonly store: RequestStore;
  readonly bind: CallerBinding;
}): {
  readonly source: Source<string, RequestSurfaceRow, RequestSafeRow>;
  readonly slices: readonly SliceSpec<RequestSafeRow>[];
  readonly uiModule: UiModule;
} {
  const source = defineSource<string, RequestSurfaceRow, RequestSafeRow>({
    id: "requests.source",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;
      for (const record of commit.records) {
        if (!REQUEST_RECORD_TYPES.has(record.type)) continue;
        const id = (record.data as { readonly id?: unknown } | undefined)?.id;
        if (typeof id === "string" && id.length > 0) {
          if (!keys.includes(id)) keys.push(id);
        } else {
          needsReset = true;
        }
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    snapshot(_partition, at) {
      const rows = deps.store.open().map(rowFromCreated);
      return { rows, rev: `req:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const rows: RequestSurfaceRow[] = [];
      for (const key of keys) {
        const parsed = RequestId.safeParse(key);
        if (!parsed.success) continue;
        const state = deps.store.getById(parsed.data);
        if (state?.status === "open") {
          rows.push(rowFromCreated(state.created));
        }
      }
      return { rows, rev: `req:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: RequestSurfaceRow): RequestSafeRow | null {
      if (!canViewRequest(auth, row, deps.bind)) return null;
      if (auth.audience === "publicLine") {
        return {
          id: row.id,
          question: row.question,
          kind: row.kind,
          title: row.kind === "permission" ? "Разрешение" : "Запрос",
          to: row.to,
          ...(row.answerPolicy === undefined ? {} : { answerPolicy: row.answerPolicy }),
          ...(row.deadline === undefined ? {} : { deadline: row.deadline }),
          redacted: true,
        };
      }
      if (auth.audience === "model" && row.answerPolicy === "owner-only") {
        return {
          id: row.id,
          question: row.question,
          kind: row.kind,
          title: "Запрос владельцу",
          to: row.to,
          answerPolicy: row.answerPolicy,
          ...(row.deadline === undefined ? {} : { deadline: row.deadline }),
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: RequestSafeRow): boolean {
      if (scope.kind === "run" && scope.run !== undefined) {
        return matchesRunAddress(row.from, scope.run) || matchesRunAddress(row.to, scope.run);
      }
      if (scope.kind === "session" && scope.session !== undefined) {
        return matchesSessionAddress(row.from, scope.session) || matchesSessionAddress(row.to, scope.session);
      }
      return true;
    },
    nextChangeAt(row, now) {
      return nextDeadlineChangeAt(row.deadline, now);
    },
  });

  const openSlice = defineSlice<RequestSafeRow>({
    id: "requests.open",
    source,
    title: "Ждут решения",
    more: target.screen("requests.inbox"),
    scopeMode: "any",
    globalUrgent: true,
    project(row, ctx): Item {
      const urgent =
        row.answerPolicy === "owner-only" ||
        row.kind === "permission" ||
        row.question === "access.ask" ||
        (row.deadline !== undefined && row.deadline - ctx.now <= URGENT_DEADLINE_WINDOW_MS);
      const measures: Measure[] = [];
      if (row.deadline !== undefined) {
        measures.push({ kind: "time", at: row.deadline, meaning: "due" });
      }
      const nextChangeAt = nextDeadlineChangeAt(row.deadline, ctx.now);
      const subtitle =
        row.redacted
          ? undefined
          : row.from !== undefined
            ? `${addressSummary(row.from)} → ${addressSummary(row.to)}`
            : `Адресат: ${addressSummary(row.to)}`;
      const commands =
        row.to.kind === "owner" ? [REQUEST_ANSWER, REQUEST_CANCEL] : [REQUEST_RESOLVE, REQUEST_CANCEL];
      const runFrom =
        row.from?.kind === "client" && row.from.id.startsWith("run:")
          ? row.from.id.slice(4)
          : undefined;
      return {
        id: `request/${row.id}`,
        subject: { kind: "request", id: row.id },
        decisionKey: requestDecisionKey(row.id),
        severity: urgent ? "urgent" : "act",
        short: row.kind === "permission" ? "Разрешение" : "Запрос",
        title: row.title,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: row.question === "access.ask" ? "system" : "agent",
        measures,
        open: target.entity("request", row.id),
        commands,
        ...(nextChangeAt === undefined ? {} : { nextChangeAt }),
        ...(runFrom === undefined ? {} : { run: runFrom }),
        ...(row.deadline === undefined ? {} : { sortAt: row.deadline }),
      };
    },
  });

  return {
    source,
    slices: [openSlice],
    uiModule: requestsUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/requests`. */
export function requestsUiModule(): UiModule {
  return defineUiModule({
    id: "requests",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "requests.inbox",
        title: "Запросы",
        params: z.object({
          status: z.enum(["open", "answered", "cancelled", "expired"]).optional(),
          cursor: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [REQUEST_ASK],
        description: "Открытые вопросы, подтверждения и история решений",
      },
      {
        id: "requests.request",
        title: "Запрос",
        owns: "request",
        params: z.object({ id: z.string().min(1) }),
        layouts: ["full", "pane", "card"],
        commands: [REQUEST_ANSWER, REQUEST_RESOLVE, REQUEST_CANCEL],
        description: "Карточка запроса и форма ответа",
      },
    ],
  });
}
