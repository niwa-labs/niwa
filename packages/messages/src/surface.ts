/**
 * Surface source, glance slice, and UI module manifest for `@niwa-labs/messages`.
 *
 * Pure server module (zero React imports):
 * - Evaluates authorization and redaction strictly in `visible(auth, row)` before counting.
 * - Uses keyed invalidation on `message.sent`, `message.received`, and `message.delivered`.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import { stableJson, type Address } from "@niwa-labs/core";
import type { CallerBinding } from "@niwa-labs/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type ReadContext,
  type ResolvedScope,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import type { Message, MessageBodyType, MessageId } from "./envelope.ts";
import { MessageDelivered, MessageReceived, MessageSent, describeMessage } from "./records.ts";
import type { MessageStore } from "./store.ts";

const KIND_LABELS: Record<MessageBodyType, string> = {
  assignment: "Поручение",
  update: "Сообщение",
  question: "Вопрос",
  answer: "Ответ",
  result: "Результат",
  failure: "Ошибка",
};

export interface MessageSurfaceRow {
  readonly id: MessageId;
  readonly seq: number;
  readonly from: Address;
  readonly to: Address;
  readonly kind: MessageBodyType;
  readonly description: string;
  readonly task?: string;
  readonly replied: boolean;
}

export interface MessageSafeRow {
  readonly id: MessageId;
  readonly seq: number;
  readonly from: Address;
  readonly to: Address;
  readonly kind: MessageBodyType;
  readonly description: string;
  readonly task?: string;
  readonly replied: boolean;
  readonly redacted: boolean;
}

function sameAddress(a: Address, b: Address): boolean {
  return stableJson(a) === stableJson(b);
}

function addressSummary(address: Address): string {
  if (address.kind === "owner") return "Владелец";
  if (address.kind === "session") return [address.harness, address.id].filter(Boolean).join(" · ");
  return address.id;
}

function runIdOfAddress(address: Address): string | undefined {
  if (!("id" in address)) return undefined;
  if (address.kind === "client" && address.id.startsWith("run:")) return address.id.slice(4);
  if (/^run-[0-9a-z-]+$/i.test(address.id)) return address.id;
  return undefined;
}

function matchesSessionAddress(address: Address, session: string): boolean {
  if (address.kind !== "session") return false;
  return address.id === session || `${address.harness} ${address.id}` === session;
}

function canViewMessage(auth: ReadContext, row: MessageSurfaceRow, bind: CallerBinding): boolean {
  if (auth.isOwner) return true;
  const hasList = auth.canCall("message.list");
  const hasGet = auth.canCall("message.get", row.id);
  if (!hasList && !hasGet) return false;

  const me = bind(auth.caller);
  if (me !== undefined) {
    return sameAddress(me, row.to) || sameAddress(me, row.from);
  }
  if (auth.principal.kind === "run") {
    return runIdOfAddress(row.from) === auth.principal.id || runIdOfAddress(row.to) === auth.principal.id;
  }
  return auth.audience === "delegate" && hasList;
}

function rowFromEntry(
  entry: { readonly seq: number; readonly message: Message },
  replied: boolean,
): MessageSurfaceRow {
  return {
    id: entry.message.id,
    seq: entry.seq,
    from: entry.message.from,
    to: entry.message.to,
    kind: entry.message.body.type,
    description: describeMessage(entry.message),
    ...(entry.message.task === undefined ? {} : { task: entry.message.task }),
    replied,
  };
}

function isAddressLike(value: unknown): value is Address {
  return typeof value === "object" && value !== null && typeof (value as { kind?: unknown }).kind === "string";
}

/** Build the messages `Source`, `messages.unread` slice, and `messages` UI module manifest. */
export function createMessagesSurface(deps: {
  readonly store: MessageStore;
  readonly bind: CallerBinding;
}): {
  readonly source: Source<string, MessageSurfaceRow, MessageSafeRow>;
  readonly slices: readonly SliceSpec<MessageSafeRow>[];
  readonly uiModule: UiModule;
} {
  const source = defineSource<string, MessageSurfaceRow, MessageSafeRow>({
    id: "messages.source",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let needsReset = false;
      for (const record of commit.records) {
        if (record.type === MessageSent.name || record.type === MessageReceived.name) {
          const data = record.data as { readonly id?: unknown; readonly from?: unknown; readonly to?: unknown } | undefined;
          if (typeof data?.id === "string" && data.id.length > 0) {
            keys.add(data.id);
            if (isAddressLike(data.from) && isAddressLike(data.to) && !sameAddress(data.from, data.to)) {
              for (const priorId of deps.store.idsBetween(data.to, data.from)) {
                keys.add(priorId);
              }
            }
          } else {
            needsReset = true;
          }
        } else if (record.type === MessageDelivered.name) {
          const id = (record.data as { readonly message?: { readonly id?: unknown } } | undefined)?.message?.id;
          if (typeof id === "string" && id.length > 0) {
            keys.add(id);
          } else {
            needsReset = true;
          }
        }
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const entries = deps.store.listEntries({ order: "desc" });
      const latestByPair = new Map<string, number>();
      for (const entry of entries) {
        const pairKey = `${stableJson(entry.message.from)}\0${stableJson(entry.message.to)}`;
        const prev = latestByPair.get(pairKey);
        if (prev === undefined || entry.seq > prev) {
          latestByPair.set(pairKey, entry.seq);
        }
      }
      const rows = entries.map((entry) => {
        const replyPair = `${stableJson(entry.message.to)}\0${stableJson(entry.message.from)}`;
        const replySeq = latestByPair.get(replyPair);
        const replied = replySeq !== undefined && replySeq > entry.seq;
        return rowFromEntry(entry, replied);
      });
      return { rows, rev: `msg:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const rows: MessageSurfaceRow[] = [];
      for (const key of keys) {
        const entry = deps.store.findEntry(key);
        if (entry === undefined) continue;
        const replySeq = deps.store.latestSeqBetween(entry.message.to, entry.message.from);
        const replied = replySeq !== undefined && replySeq > entry.seq;
        rows.push(rowFromEntry(entry, replied));
      }
      return { rows, rev: `msg:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: MessageSurfaceRow): MessageSafeRow | null {
      if (!canViewMessage(auth, row, deps.bind)) return null;
      if (auth.audience === "publicLine") {
        return {
          ...row,
          description: KIND_LABELS[row.kind],
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: MessageSafeRow): boolean {
      if (scope.kind === "session" && scope.session !== undefined) {
        return matchesSessionAddress(row.from, scope.session) || matchesSessionAddress(row.to, scope.session);
      }
      if (scope.kind === "run" && scope.run !== undefined) {
        return runIdOfAddress(row.from) === scope.run || runIdOfAddress(row.to) === scope.run;
      }
      return true;
    },
  });

  const unreadSlice = defineSlice<MessageSafeRow>({
    id: "messages.unread",
    source,
    title: "Сообщения",
    more: target.screen("messages.list"),
    scopeMode: "any",
    select(row, ctx) {
      if (row.replied) return false;
      const viewer: Address | undefined = ctx.auth.isOwner
        ? { kind: "owner" }
        : deps.bind(ctx.auth.caller);
      if (viewer === undefined) return false;
      return sameAddress(row.to, viewer) && !sameAddress(row.from, viewer);
    },
    project(row): Item {
      const severity = row.kind === "question" || row.kind === "failure" ? "act" : "notice";
      const subtitle = row.redacted ? undefined : `${addressSummary(row.from)} → ${addressSummary(row.to)}`;
      const run = runIdOfAddress(row.from) ?? runIdOfAddress(row.to);
      return {
        id: `message/${row.id}`,
        subject: { kind: "message", id: row.id },
        severity,
        short: KIND_LABELS[row.kind],
        title: row.description,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: row.from.kind === "owner" ? "system" : "agent",
        measures: [],
        open: target.entity("message", row.id),
        commands: ["message.send"],
        ...(row.task === undefined ? {} : { related: [{ kind: "task", id: row.task }] }),
        ...(run === undefined ? {} : { run }),
      };
    },
  });

  return {
    source,
    slices: [unreadSlice],
    uiModule: messagesUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/messages`. */
export function messagesUiModule(): UiModule {
  return defineUiModule({
    id: "messages",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "messages.list",
        title: "Сообщения",
        params: z.object({
          cursor: z.string().optional(),
          task: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["message.send"],
        description: "Входящие и исходящие сообщения агентов и задач",
      },
      {
        id: "messages.message",
        title: "Сообщение",
        owns: "message",
        params: z.object({ id: z.string().min(1) }),
        layouts: ["full", "pane", "card"],
        commands: ["message.send"],
        description: "Карточка сообщения и ответ отправителю",
      },
    ],
  });
}
