/**
 * Browser-safe Session Goal presets, status labels and formatting helpers for the sessions UI.
 *
 * These helpers never shorten a verification command's output silently: a preview is always
 * annotated with its full size when known and an explicit pointer to the complete output.
 */

import type { WorkState } from "@niwa-labs/ui-kit";

import { formatTokens } from "./transcript.ts";

import type {
  Goal as CanonicalSessionGoal,
  GoalCommandCheck as CanonicalGoalCommandCheck,
  GoalExecutionWait as CanonicalGoalExecutionWait,
  GoalLastVerification as CanonicalGoalVerification,
  GoalStatus as CanonicalGoalStatus,
  GoalStatusReason as CanonicalGoalStatusReason,
  GoalVerificationMode as CanonicalGoalVerificationMode,
} from "../contracts.ts";

/** Goal lifecycle status, matching the canonical goal schema. */
export type GoalStatus = CanonicalGoalStatus;
export type GoalStatusReason = CanonicalGoalStatusReason;
/** Operator verification mode; `null` lets the harness choose. */
export type GoalVerificationMode = CanonicalGoalVerificationMode;
export type GoalExecutionWait = CanonicalGoalExecutionWait;
export type GoalCommandCheck = CanonicalGoalCommandCheck;
export type GoalVerification = CanonicalGoalVerification;
/** The session's goal projection, as `session.get` and `session.goal.get` return it. */
export type SessionGoal = CanonicalSessionGoal;

/** One goal preset: a time and turn budget, or no limits at all. */
export interface GoalPreset {
  readonly id: "quick" | "work" | "night" | "day" | "marathon" | "unlimited";
  readonly label: string;
  readonly summary: string;
  readonly timeBudgetSeconds: number | null;
  readonly turnBudget: number | null;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** The six operator presets named by the Session Goal contract. */
export const GOAL_PRESETS: readonly GoalPreset[] = [
  { id: "quick", label: "Quick", summary: "30м · 15 ходов", timeBudgetSeconds: 30 * MINUTE, turnBudget: 15 },
  { id: "work", label: "Work", summary: "2ч · 50 ходов", timeBudgetSeconds: 2 * HOUR, turnBudget: 50 },
  { id: "night", label: "Night", summary: "12ч · 200 ходов", timeBudgetSeconds: 12 * HOUR, turnBudget: 200 },
  { id: "day", label: "Day", summary: "24ч · 400 ходов", timeBudgetSeconds: 24 * HOUR, turnBudget: 400 },
  { id: "marathon", label: "Marathon", summary: "48ч · 800 ходов", timeBudgetSeconds: 48 * HOUR, turnBudget: 800 },
  {
    id: "unlimited",
    label: "Unlimited",
    summary: "без лимитов времени, ходов и токенов",
    timeBudgetSeconds: null,
    turnBudget: null,
  },
];

export const GOAL_PRESET_BY_ID: Readonly<Record<GoalPreset["id"], GoalPreset>> = Object.fromEntries(
  GOAL_PRESETS.map((preset) => [preset.id, preset]),
) as Record<GoalPreset["id"], GoalPreset>;

/** Budget fields for `session.goal.create`: Unlimited omits the caps. */
export function goalPresetCreateBudgets(preset: GoalPreset): Record<string, number> {
  if (preset.timeBudgetSeconds === null || preset.turnBudget === null) return {};
  return { timeBudgetSeconds: preset.timeBudgetSeconds, turnBudget: preset.turnBudget };
}

/** The current goal facts needed to extend its budgets without shrinking or tightening a cap. */
export interface GoalBudgetContext {
  readonly tokenBudget?: number | null;
  readonly turnBudget?: number | null;
  readonly timeBudgetSeconds?: number | null;
  readonly tokensUsed?: number;
  readonly turnsUsed?: number;
  readonly timeUsedSeconds?: number;
}

/** Extend one finite cap by the preset amount from the larger of its cap or usage; unlimited stays null. */
function extendedCap(presetAmount: number, cap: number | null | undefined, used: number | undefined): number | null {
  if (cap === null || cap === undefined) return null;
  return Math.max(cap, used ?? 0) + presetAmount;
}

/**
 * Budget fields for `session.goal.patch` (extend). Unlimited clears every cap, including tokens;
 * a finite preset adds its time and turn amounts to max(existing finite cap, used) so an exhausted
 * goal re-arms with fresh room, and an unlimited dimension stays unlimited. Creation presets stay
 * absolute through `goalPresetCreateBudgets`.
 */
export function goalPresetPatchBudgets(
  preset: GoalPreset,
  goal: GoalBudgetContext | null = null,
): Record<string, number | null> {
  if (preset.timeBudgetSeconds === null || preset.turnBudget === null) {
    return { tokenBudget: null, turnBudget: null, timeBudgetSeconds: null };
  }
  if (goal === null) {
    return { timeBudgetSeconds: preset.timeBudgetSeconds, turnBudget: preset.turnBudget };
  }
  return {
    timeBudgetSeconds: extendedCap(preset.timeBudgetSeconds, goal.timeBudgetSeconds, goal.timeUsedSeconds),
    turnBudget: extendedCap(preset.turnBudget, goal.turnBudget, goal.turnsUsed),
  };
}

/** Build the optional `goal` block of `session.start` for a chosen preset and objective. */
export function goalPromptForPreset(preset: GoalPreset, objective: string): Record<string, unknown> {
  const text = objective.trim();
  const budgets = goalPresetCreateBudgets(preset);
  // An empty objective infers the goal from the prompt; budgets alone are a valid one-shot goal.
  return text === "" ? budgets : { objective: text, ...budgets };
}

/** Format a duration in seconds such as `45с`, `15м`, `2ч`, `12ч 00м`. */
export function formatGoalSeconds(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "—";
  const seconds = Math.floor(totalSeconds);
  if (seconds < MINUTE) return `${seconds}с`;
  const minutes = Math.floor(seconds / MINUTE);
  if (minutes < 60) return `${minutes}м`;
  return `${Math.floor(minutes / 60)}ч ${String(minutes % 60).padStart(2, "0")}м`;
}

export interface GoalStatusMeta {
  readonly label: string;
  readonly ring: WorkState;
  readonly badgeVariant: "default" | "secondary" | "destructive" | "outline";
}

const GOAL_STATUS_META: Readonly<Record<GoalStatus, GoalStatusMeta>> = {
  active: { label: "Активна", ring: "running", badgeVariant: "default" },
  paused: { label: "Пауза", ring: "waiting", badgeVariant: "outline" },
  blocked: { label: "Заблокирована", ring: "failed", badgeVariant: "destructive" },
  complete: { label: "Завершена", ring: "done", badgeVariant: "secondary" },
  budget_limited: { label: "Лимит бюджета", ring: "waiting", badgeVariant: "outline" },
  usage_limited: { label: "Лимит провайдера", ring: "waiting", badgeVariant: "outline" },
};

export function goalStatusMeta(status: string | undefined): GoalStatusMeta {
  if (status !== undefined && Object.hasOwn(GOAL_STATUS_META, status)) {
    return GOAL_STATUS_META[status as GoalStatus];
  }
  return {
    label: status === undefined || status === "" ? "Неизвестное состояние" : `Неизвестное состояние (${status})`,
    ring: "pending",
    badgeVariant: "outline",
  };
}

const STATUS_REASON_LABELS: Readonly<Record<string, string>> = {
  // complete
  worker_proposal: "Предложено исполнителем",
  verifier_met: "Проверка пройдена",
  user_requested: "Запрошено пользователем",
  // paused
  restarted: "Сессия перезапущена",
  retracted: "Цель отозвана",
  message_undelivered: "Сообщение не доставлено",
  infra_retryable: "Инфраструктурная повторная попытка",
  accounting_unavailable: "Учёт недоступен",
  questionnaire_failed: "Опрос не удался",
  verifier_unavailable: "Проверяющий недоступен",
  route_unavailable: "Маршрут недоступен",
  verifier_timeout: "Проверяющий не успел",
  verifier_protocol: "Ошибка протокола проверки",
  verifier_runtime: "Ошибка проверяющего",
  verifier_budget: "Бюджет проверяющего исчерпан",
  verifier_capability: "Проверка не поддерживается",
  verifier_aborted: "Проверка прервана",
  no_progress: "Нет прогресса",
  no_progress_after_completion_claim: "Нет прогресса после заявления о завершении",
  // blocked
  worker_reported: "Сообщено исполнителем",
  safety_policy: "Политика безопасности",
  verifier_impossible: "Проверка невозможна",
  // budget_limited
  token: "Лимит токенов",
  main_turn: "Лимит ходов",
  active_time: "Лимит времени",
  // usage_limited
  provider_quota: "Квота провайдера",
  rate_limit: "Ограничение частоты",
};

function reasonToken(raw: string): string | undefined {
  const token = raw.split(/[:./]/).filter((part) => part.length > 0).at(-1);
  if (token === undefined) return undefined;
  return STATUS_REASON_LABELS[token];
}

function rawReasonOf(reason: unknown): { status?: string; reason?: string } | undefined {
  if (typeof reason === "string" && reason.trim().length > 0) {
    return { reason: reason.trim() };
  }
  if (reason === null || reason === undefined || typeof reason !== "object" || Array.isArray(reason)) {
    return undefined;
  }
  const record = reason as Record<string, unknown>;
  const status = typeof record.status === "string"
    ? record.status
    : typeof record.kind === "string"
      ? record.kind
      : undefined;
  if (typeof record.reason === "string" && record.reason.trim().length > 0) {
    return { ...(status === undefined ? {} : { status }), reason: record.reason.trim() };
  }
  const keyed = Object.entries(record).find(([, value]) => typeof value === "string");
  if (keyed !== undefined) {
    const [key, value] = keyed;
    return { status: key, reason: String(value) };
  }
  return undefined;
}

/** A readable label for any known status reason, and a graceful label for future unknown reasons. */
export function goalStatusReasonLabel(reason: unknown): string | undefined {
  const parsed = rawReasonOf(reason);
  if (parsed?.reason === undefined) return undefined;
  return reasonToken(parsed.reason) ?? `Причина: ${parsed.reason}`;
}

const EXECUTION_WAIT_LABELS: Readonly<Record<string, string>> = {
  questionnaire: "Ожидание ответа на вопросы",
  permission: "Ожидание разрешения",
  plan: "Ожидание утверждения плана",
  required_background: "Ожидание фоновой задачи",
  automation_owner_conflict: "Конфликт владельца автоматизации",
  dependency_unavailable: "Зависимость недоступна",
  verification: "Ожидание проверки",
  unknown: "Причина неизвестна",
};

export function executionWaitLabel(wait: GoalExecutionWait | null | undefined): string | undefined {
  if (wait === null || wait === undefined) return undefined;
  const key = typeof wait.reason === "string" ? wait.reason : "unknown";
  return EXECUTION_WAIT_LABELS[key] ?? `Ожидание (${key})`;
}

const VERIFICATION_VERDICT_LABELS: Readonly<Record<string, string>> = {
  met: "Выполнено",
  not_met: "Не выполнено",
  impossible: "Невозможно выполнить",
  inconclusive: "Неубедительно",
};

const VERIFICATION_BACKEND_LABELS: Readonly<Record<string, string>> = {
  command: "Команда",
  evaluator: "Оценщик",
  subagent: "Субагент",
};

export function verificationVerdictLabel(verdict: string | undefined): string {
  if (verdict === undefined || verdict === "") return "Нет вердикта";
  return VERIFICATION_VERDICT_LABELS[verdict] ?? verdict;
}

export function verificationBackendLabel(backend: string | undefined): string {
  if (backend === undefined || backend === "") return "Проверка";
  return VERIFICATION_BACKEND_LABELS[backend] ?? backend;
}

const VERIFICATION_MODE_LABELS: Readonly<Record<string, string>> = {
  none: "Без проверяющего",
  evaluator: "Оценщик",
  subagent: "Субагент",
};

export function verificationModeLabel(mode: string | null | undefined): string | undefined {
  if (mode === null || mode === undefined || mode === "") return undefined;
  return VERIFICATION_MODE_LABELS[mode] ?? mode;
}

export interface GoalUsageLine {
  readonly key: "time" | "turns" | "tokens";
  readonly label: string;
  readonly text: string;
  readonly percent?: number;
}

function percentOf(used: number, budget: number | null | undefined): number | undefined {
  if (budget === null || budget === undefined || budget <= 0) return undefined;
  return Math.min(100, Math.round((used / budget) * 100));
}

function budgetSuffix(budget: number | null | undefined, format: (value: number) => string): string {
  if (budget === null || budget === undefined) return "∞";
  return format(budget);
}

/** Usage and cap lines for the goal panel: time, turns and fresh tokens. */
export function goalUsageLines(goal: SessionGoal): GoalUsageLine[] {
  const timeUsed = goal.timeUsedSeconds ?? 0;
  const turnsUsed = goal.turnsUsed ?? 0;
  const tokensUsed = goal.tokensUsed ?? 0;
  const timePercent = percentOf(timeUsed, goal.timeBudgetSeconds);
  const turnsPercent = percentOf(turnsUsed, goal.turnBudget);
  const tokensPercent = percentOf(tokensUsed, goal.tokenBudget);
  return [
    {
      key: "time",
      label: "Время",
      text: `${formatGoalSeconds(timeUsed)} / ${budgetSuffix(goal.timeBudgetSeconds, formatGoalSeconds)}`,
      ...(timePercent === undefined ? {} : { percent: timePercent }),
    },
    {
      key: "turns",
      label: "Ходы",
      text: `${turnsUsed} / ${budgetSuffix(goal.turnBudget, String)}`,
      ...(turnsPercent === undefined ? {} : { percent: turnsPercent }),
    },
    {
      key: "tokens",
      label: "Токены",
      text: `${formatTokens(tokensUsed)} / ${budgetSuffix(goal.tokenBudget, formatTokens)}`,
      ...(tokensPercent === undefined ? {} : { percent: tokensPercent }),
    },
  ];
}

/** Keep a harness pointer verbatim: strings exactly as sent, other JSON as its own text. */
function verbatimPointer(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function sizeOf(check: GoalCommandCheck): { total?: number; unit?: "Б" | "симв." } {
  if (typeof check.totalBytes === "number" && Number.isFinite(check.totalBytes) && check.totalBytes >= 0) {
    return { total: check.totalBytes, unit: "Б" };
  }
  if (typeof check.totalChars === "number" && Number.isFinite(check.totalChars) && check.totalChars >= 0) {
    return { total: check.totalChars, unit: "симв." };
  }
  return {};
}

export interface CommandCheckPreview {
  /** The excerpt exactly as the schema provided it. */
  readonly excerpt?: string;
  /** True when the excerpt is only a preview of a larger output. */
  readonly truncated: boolean;
  /** Full output size when the schema reports it. */
  readonly total?: number;
  /** Unit of `total` (`Б` for bytes, `симв.` for characters). */
  readonly unit?: "Б" | "симв.";
  /** Explicit pointer to the complete output, kept verbatim. */
  readonly fullOutputRef?: string;
  /** Additional harness-supplied retrieval pointers (`readHint` / `readFull`). */
  readonly readHint?: string;
  readonly readFull?: string;
  /** Explicit annotation for a truncated preview; always names size and the read pointer. */
  readonly truncationNote?: string;
}

/**
 * Describe the output preview of a verification command check. Never drops the full output
 * reference: any excerpted preview is annotated with its full size and the read-full pointer.
 */
export function commandCheckPreview(check: GoalCommandCheck): CommandCheckPreview {
  const excerpt = typeof check.outputExcerpt === "string" && check.outputExcerpt.length > 0
    ? check.outputExcerpt
    : undefined;
  const fullOutputRef = verbatimPointer(check.fullOutputRef);
  const readHint = typeof check.readHint === "string" && check.readHint.length > 0 ? check.readHint : undefined;
  const readFull = typeof check.readFull === "string" && check.readFull.length > 0 ? check.readFull : undefined;
  const size = sizeOf(check);
  // A command check excerpt is a preview by contract: any size or retrieval pointer beside it
  // means the complete output lives elsewhere and the preview must say how to get it.
  const pointer = fullOutputRef ?? readFull ?? readHint;
  const truncated = excerpt !== undefined && (pointer !== undefined || size.total !== undefined);
  const base = {
    ...(excerpt === undefined ? {} : { excerpt }),
    truncated,
    ...(size.total === undefined ? {} : { total: size.total }),
    ...(size.unit === undefined ? {} : { unit: size.unit }),
    ...(fullOutputRef === undefined ? {} : { fullOutputRef }),
    ...(readHint === undefined ? {} : { readHint }),
    ...(readFull === undefined ? {} : { readFull }),
  };
  if (!truncated) return base;
  const sizeText = size.total === undefined ? "полный размер не указан" : `всего ${size.total} ${size.unit ?? ""}`.trim();
  const pointerText = pointer === undefined ? "полный вывод недоступен по ссылке" : `полный вывод: ${pointer}`;
  return { ...base, truncationNote: `Предпросмотр сокращён · ${sizeText} · ${pointerText}` };
}

/** Command check summary: command, exit code or timeout, duration, pass/fail. */
export function commandCheckSummary(check: GoalCommandCheck): string {
  const exit = check.timedOut === true
    ? "таймаут"
    : check.exitCode === null || check.exitCode === undefined
      ? "код —"
      : `код ${check.exitCode}`;
  const parts = [check.passed ? "пройдена" : "не пройдена", exit];
  if (typeof check.durationMs === "number" && Number.isFinite(check.durationMs)) {
    parts.push(`${Math.max(0, Math.round(check.durationMs))} мс`);
  }
  return parts.join(" · ");
}

/** Statuses whose exhausted cap can be re-armed by extending the budget. */
export function goalCanExtend(goal: SessionGoal): boolean {
  return goal.status === "budget_limited" || goal.status === "usage_limited" || goal.status === "paused";
}

/** Whether a goal is terminal (complete) and only clear remains available. */
export function goalIsTerminal(goal: SessionGoal): boolean {
  return goal.status === "complete";
}

/** Whether resuming the goal from this status is meaningful. */
export function goalCanResume(goal: SessionGoal): boolean {
  return goal.status === "paused" || goal.status === "blocked" || goal.status === "budget_limited" || goal.status === "usage_limited";
}

/** Whether pausing the goal from this status is meaningful. */
export function goalCanPause(goal: SessionGoal): boolean {
  return goal.status === "active";
}

/** A compact single-line goal summary for cards and lists. */
export function formatGoalSummary(goal: SessionGoal): string {
  const status = goalStatusMeta(goal.status).label;
  const reason = goalStatusReasonLabel(goal.statusReason);
  const usage = [
    `${formatGoalSeconds(goal.timeUsedSeconds ?? 0)} / ${budgetSuffix(goal.timeBudgetSeconds, formatGoalSeconds)}`,
    `${goal.turnsUsed ?? 0} / ${budgetSuffix(goal.turnBudget, String)} ход.`,
  ].join(" · ");
  return reason === undefined ? `${status} · ${usage}` : `${status} (${reason}) · ${usage}`;
}
