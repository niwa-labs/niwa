/**
 * Pure browser-safe formatting and transcript projection helpers for `@niwa-labs/sessions` UI screens.
 */

import type { WorkState } from "@niwa-labs/ui-kit";

import type {
  ObservationConfidence,
  OperationResolveDecision,
  OperationState,
  OriginKind,
  PoolGate,
  PoolObservation,
  PoolProbeOutcome,
  PoolSummary,
  SessionEntry,
  SessionRecord,
  UsageTotals,
} from "../contracts.ts";

export type TranscriptRecord = SessionRecord;

export type TranscriptItem =
  | { kind: "turn"; key: string; role: "user" | "assistant"; text: string; model?: string | undefined }
  | {
      kind: "tool";
      key: string;
      name: string;
      category?: string | undefined;
      target?: string | undefined;
      paths?: string[] | undefined;
      input: unknown;
      output: unknown;
      state: "running" | "done" | "failed";
    }
  | { kind: "note"; key: string; label: string; text: string; collapsible?: boolean };

function userText(record: Extract<SessionRecord, { kind: "user" }>): string {
  let text = "";
  let cursor = 0;
  for (const { from, to } of [...(record.inserted ?? [])].sort((a, b) => a.from - b.from)) {
    if (from > cursor) text += record.text.slice(cursor, from);
    cursor = Math.max(cursor, to);
  }
  return text + record.text.slice(cursor);
}

/** A structured text reply can be stored by the harness as a JSON answer envelope. */
function assistantText(text: string): string {
  const candidate = text.trim();
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return text;

  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch {
    return text;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, "answer") &&
    "answer" in value &&
    typeof value.answer === "string" &&
    value.answer.trim() !== ""
  ) {
    return value.answer;
  }
  return text;
}

/**
 * The items of a transcript, in order. A tool result joins the call it answers by the call's id,
 * wherever it lies after it; a call with no result yet is running; a result whose call is not in
 * the page (it lies before the window) stands alone.
 */
export function itemsOf(records: readonly SessionRecord[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const open = new Map<string, Extract<TranscriptItem, { kind: "tool" }>>();
  records.forEach((record, index) => {
    const key =
      record.kind === "tool-call" || record.kind === "tool-result"
        ? `tool:${record.callId}`
        : record.locator ?? `#${String(index)}`;
    switch (record.kind) {
      case "user": {
        const text = userText(record);
        if (text.trim() !== "" || !record.inserted?.length || record.images?.length) {
          items.push({
            kind: "turn",
            key,
            role: "user",
            text: text.trim() === "" && record.images?.length ? "[изображение]" : text,
          });
        }
        return;
      }
      case "assistant":
        items.push({ kind: "turn", key, role: "assistant", text: assistantText(record.text), model: record.model });
        return;
      case "thinking":
        items.push({
          kind: "note",
          key,
          label: "Ход мыслей",
          collapsible: !record.redacted && !!record.text,
          text: record.redacted ? "Содержимое скрыто агентом." : record.text,
        });
        return;
      case "tool-call": {
        const tool: Extract<TranscriptItem, { kind: "tool" }> = {
          kind: "tool",
          key,
          name: record.name,
          category: record.category,
          target: record.target,
          paths: record.paths,
          input: record.input,
          output: undefined,
          state: "running",
        };
        open.set(record.callId, tool);
        items.push(tool);
        return;
      }
      case "tool-result": {
        const call = open.get(record.callId);
        const state = record.ok === false ? "failed" : "done";
        if (call === undefined) {
          items.push({ kind: "tool", key, name: record.name ?? "Инструмент", input: undefined, output: record.output, state });
          return;
        }
        call.output = record.output;
        call.state = state;
        return;
      }
      case "checklist": {
        const done = record.items.filter((item) => item.state === "done").length;
        items.push({ kind: "note", key, label: "План", text: `Выполнено ${done} из ${record.items.length}` });
        return;
      }
      case "permission":
        items.push({
          kind: "note",
          key,
          label: "Разрешение",
          text: `${record.tool ?? "Инструмент"}: ${record.outcome === "denied" ? "отклонено" : record.outcome === "allowed" ? "разрешено" : "без ответа"}`,
        });
        return;
      case "compaction":
        items.push({
          kind: "note",
          key,
          label: "Сводка контекста",
          collapsible: record.summary.trim() !== "",
          text: record.summary,
        });
        return;
      case "nested":
        items.push({ kind: "note", key, label: "Вложенная сессия", text: `${record.child.harness}/${record.child.native}` });
        return;
      case "unknown":
        if (!record.metadata) items.push({ kind: "note", key, label: "Неизвестная запись", text: "" });
        return;
    }
  });
  return items;
}

// ---------------------------------------------------------------------------
// Usage, session, pool & operation formatting helpers
// ---------------------------------------------------------------------------

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(count);
}

export function formatCostUsd(costUsd: number): string {
  if (costUsd <= 0) return "$0";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatSessionUsage(usage: UsageTotals): { label: string; title: string } {
  const total = usage.total ?? 0;
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cachedRead = usage.cachedRead ?? 0;
  const thought = usage.thought ?? 0;
  const costUsd = usage.costUsd ?? 0;
  const parts = [`${formatTokens(total)} ток.`];
  if (costUsd > 0) parts.push(formatCostUsd(costUsd));
  const detail = [`вход ${formatTokens(input)}`, `выход ${formatTokens(output)}`];
  if (cachedRead > 0) detail.push(`кэш ${formatTokens(cachedRead)}`);
  if (thought > 0) detail.push(`мысли ${formatTokens(thought)}`);
  if (costUsd > 0) detail.push(formatCostUsd(costUsd));
  return { label: parts.join(" · "), title: detail.join(" · ") };
}

export const SESSION_STATE_RING: Readonly<Record<SessionEntry["state"], WorkState>> = {
  running: "running",
  idle: "waiting",
  ended: "done",
  unknown: "pending",
};

export const SESSION_STATE_LABEL: Readonly<Record<SessionEntry["state"], string>> = {
  running: "Идёт ход",
  idle: "Между ходами",
  ended: "Завершена",
  unknown: "Состояние неизвестно",
};

export interface FormattedPoolStatus {
  readonly slotsText: string;
  readonly unboundedText?: string;
  readonly coolingText?: string;
  readonly retryingText?: string;
  readonly uncertainText?: string;
  readonly label: string;
  readonly ariaLabel: string;
}

/**
 * Format host-wide summary counters into compact status text:
 * `"Слоты X/Y · Ожидают сброса N · Повторы M"` — hiding zero warnings, summing finite
 * parent caps only, and reporting unbounded activity separately without dividing by zero.
 */
export function formatPoolStatusSummary(summary: PoolSummary): FormattedPoolStatus {
  const slotsText =
    summary.capFinite > 0
      ? `Слоты ${summary.activeFinite}/${summary.capFinite}`
      : summary.activeUnbounded > 0
        ? `Активно ${summary.activeUnbounded} (без лимита)`
        : "Слоты 0";

  const unboundedText =
    summary.capFinite > 0 && summary.activeUnbounded > 0
      ? `Без лимита ${summary.activeUnbounded}`
      : undefined;
  const coolingText =
    summary.coolingAccounts > 0 ? `Ожидают сброса ${summary.coolingAccounts}` : undefined;
  const retryingText = summary.retrying > 0 ? `Повторы ${summary.retrying}` : undefined;
  const uncertainText =
    summary.uncertain > 0 ? `Требуют решения ${summary.uncertain}` : undefined;

  const parts = [slotsText, unboundedText, coolingText, retryingText, uncertainText].filter(
    (part): part is string => part !== undefined,
  );
  const label = parts.join(" · ");

  const ariaParts: string[] = [];
  if (summary.capFinite > 0) {
    ariaParts.push(`активных слотов ${summary.activeFinite} из ${summary.capFinite}`);
  } else {
    ariaParts.push("конечные лимиты подписок не заданы");
  }
  if (summary.activeUnbounded > 0) {
    ariaParts.push(`активных операций без лимита ${summary.activeUnbounded}`);
  }
  if (summary.coolingAccounts > 0) {
    ariaParts.push(`подписок ожидают сброса ${summary.coolingAccounts}`);
  }
  if (summary.retrying > 0) {
    ariaParts.push(`операций в повторе ${summary.retrying}`);
  }
  if (summary.uncertain > 0) {
    ariaParts.push(`операций требуют решения ${summary.uncertain}`);
  }

  return {
    slotsText,
    ...(unboundedText === undefined ? {} : { unboundedText }),
    ...(coolingText === undefined ? {} : { coolingText }),
    ...(retryingText === undefined ? {} : { retryingText }),
    ...(uncertainText === undefined ? {} : { uncertainText }),
    label,
    ariaLabel: `Подписки и повторы хоста: ${ariaParts.join(", ")}`,
  };
}

export const ORIGIN_LABELS: Readonly<Record<OriginKind, string>> = {
  owner: "Владелец",
  workflow: "Сценарий",
  session: "Сессия",
  agent: "Агент",
  host: "Хост",
  handler: "Обработчик",
  client: "Клиент",
};

export const STATE_LABELS: Readonly<Record<OperationState, string>> = {
  prepared: "Подготовлено",
  queued: "В очереди",
  reserved: "Зарезервировано",
  dispatching: "Отправка",
  running: "Выполняется",
  retry_due: "Ожидает повтора",
  cancelling: "Отменяется",
  uncertain: "Требует решения",
  succeeded: "Завершено",
  failed: "Ошибка",
  cancelled: "Отменено",
  expired: "Истёк срок",
};

export const STATE_RING_MAP: Readonly<Record<OperationState, WorkState>> = {
  prepared: "pending",
  queued: "waiting",
  reserved: "waiting",
  dispatching: "running",
  running: "running",
  retry_due: "waiting",
  cancelling: "waiting",
  uncertain: "unknown",
  succeeded: "done",
  failed: "failed",
  cancelled: "stopped",
  expired: "failed",
};

export const CONFIDENCE_LABELS: Readonly<Record<ObservationConfidence, string>> = {
  verified: "Подтверждено",
  hint: "Подсказка",
  unverified: "Не подтверждено",
};

export const PROBE_OUTCOME_LABELS: Readonly<Record<PoolProbeOutcome, string>> = {
  claimed: "Пробная операция взята из очереди и отправлена на проверку.",
  "too-early": "Слишком рано: действующий порог ожидания провайдера ещё не истёк.",
  held: "Подписка находится на удержании оператора.",
  "in-flight": "Пробная проверка для этого поколения уже выполняется.",
  "no-work": "В очереди нет готовых операций для проверки.",
};

export const RESOLVE_DECISIONS: ReadonlyArray<{
  value: OperationResolveDecision;
  label: string;
  description: string;
}> = [
  {
    value: "attach",
    label: "Привязать квитанцию",
    description: "Подтвердить доставку по проверенной квитанции и продолжить отслеживание.",
  },
  {
    value: "absent",
    label: "Подтвердить отсутствие отправки",
    description: "Подтвердить, что запрос не дошёл до провайдера, и вернуть в очередь по политике повторов.",
  },
  {
    value: "abandon",
    label: "Завершить после остановки",
    description: "Зафиксировать остановку операции и освободить занятый слот.",
  },
];

export function formatServerClock(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return "—";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatCountdown(untilMs: number, estimatedNowMs: number): { expired: boolean; text: string } {
  const remainingMs = untilMs - estimatedNowMs;
  if (remainingMs <= 0) {
    return { expired: true, text: "Ожидается подтверждение…" };
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return {
      expired: false,
      text: `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
    };
  }
  if (minutes > 0) {
    return {
      expired: false,
      text: `${minutes}:${String(seconds).padStart(2, "0")}`,
    };
  }
  return { expired: false, text: `${seconds} с` };
}

export function gateMeta(
  gate: PoolGate,
  observation?: PoolObservation,
): {
  label: string;
  ring: WorkState;
  badgeVariant: "default" | "secondary" | "destructive" | "outline";
  toneClass: string;
} {
  if (gate === "held") {
    return {
      label: "Удержание оператора",
      ring: "failed",
      badgeVariant: "destructive",
      toneClass: "text-state-failed",
    };
  }
  if (gate === "half-open") {
    return {
      label: "Пробный запрос",
      ring: "running",
      badgeVariant: "default",
      toneClass: "text-state-running",
    };
  }
  if (gate === "gated") {
    if (observation?.kind === "overload") {
      return {
        label: "Перегрузка",
        ring: "waiting",
        badgeVariant: "outline",
        toneClass: "text-state-decision",
      };
    }
    if (observation?.kind === "burst") {
      return {
        label: "Лимит 429",
        ring: "waiting",
        badgeVariant: "outline",
        toneClass: "text-state-waiting",
      };
    }
    return {
      label: "Сброс подписки",
      ring: "waiting",
      badgeVariant: "outline",
      toneClass: "text-state-waiting",
    };
  }
  return {
    label: "Открыт",
    ring: "done",
    badgeVariant: "secondary",
    toneClass: "text-state-done",
  };
}

export function isConflictError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const rec = error as { status?: unknown; code?: unknown };
    if (rec.status === 409) return true;
    if (typeof rec.code === "string" && /conflict|stale|generation|revision/i.test(rec.code)) {
      return true;
    }
  }
  if (error instanceof Error) {
    return /\b409\b|conflict|stale|generation|revision|expectedGeneration|expectedRev/i.test(error.message);
  }
  return false;
}

export function isInvalidCursorError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const rec = error as { code?: unknown };
    if (typeof rec.code === "string" && /cursor/i.test(rec.code)) return true;
  }
  if (error instanceof Error) {
    return /cursor/i.test(error.message);
  }
  return false;
}

export function generateIdempotencyKey(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `ui-${prefix}-${random}`.slice(0, 128);
}

/** Check whether a viewer summary permits calling `actionName`. */
export function viewerCan(
  viewer: { readonly isOwner: boolean; readonly allowedActions?: readonly string[]; readonly capabilities?: readonly string[] } | null,
  actionName: string,
): boolean {
  if (viewer === null) return false;
  if (viewer.isOwner) return true;
  if (viewer.allowedActions !== undefined) {
    return viewer.allowedActions.includes(actionName) || viewer.allowedActions.includes("*");
  }
  if (viewer.capabilities !== undefined) {
    return viewer.capabilities.includes(actionName) || viewer.capabilities.includes("*");
  }
  return false;
}
