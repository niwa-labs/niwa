/**
 * Session Goal operator panel for the Cockpit session screen.
 *
 * Shows the live goal status, usage against its limits, execution waits, the last verification
 * including the command check and its full-output pointer, and offers the six operator presets
 * plus pause, resume, extend, clear and create controls. Every mutation is gated by the viewer's
 * allowed actions; the operator-only actions are never offered to a viewer that lacks them.
 */

import { useNiwa, type ViewerSummary } from "@niwa-labs/ui";
import { Alert, Badge, Button, Card, Input, Textarea } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useRef, useState } from "react";

import type { GoalPreset, SessionGoal } from "./goal.ts";
import {
  GOAL_PRESETS,
  commandCheckPreview,
  commandCheckSummary,
  executionWaitLabel,
  formatGoalSeconds,
  formatGoalSummary,
  goalCanExtend,
  goalCanPause,
  goalCanResume,
  goalPresetCreateBudgets,
  goalPresetPatchBudgets,
  goalStatusMeta,
  goalStatusReasonLabel,
  goalUsageLines,
  verificationBackendLabel,
  verificationModeLabel,
  verificationVerdictLabel,
} from "./goal.ts";
import { viewerCan } from "./transcript.ts";

interface SessionGoalGetResponse {
  readonly goal?: SessionGoal | null;
}

interface SessionGoalMutationResponse {
  readonly goal?: SessionGoal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnsupportedError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /unsupported/i.test(code)) return true;
  }
  return /unsupported|not supported|does not support|not implemented/i.test(errorMessage(error));
}

function isUnavailableSessionError(error: unknown): boolean {
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^(denied|forbidden|not_found|notfound)$/i.test(code)) return true;
  return /^no session\b/i.test(errorMessage(error));
}

export interface GoalPanelProps {
  readonly sessionId: string;
  readonly goal: SessionGoal | null | undefined;
  readonly viewer: ViewerSummary | null;
  /** Current session state: creation is not offered for an ended session. */
  readonly sessionState?: string;
  /** Collapse the empty creation form behind a compact toggle button (e.g. narrow desk sidebar). */
  readonly compactEmpty?: boolean;
  /** Reports a goal change; `source` tells a mutation from a fallback read. */
  readonly onChange?: (goal: SessionGoal | null, source?: "read" | "mutation") => void;
}

interface CreateFormState {
  readonly objective: string;
  readonly preset: GoalPreset["id"];
  readonly verifyCommand: string;
  readonly verificationMode: "" | "none" | "evaluator" | "subagent";
  readonly verifyTimeoutSeconds: string;
}

const EMPTY_FORM: CreateFormState = {
  objective: "",
  preset: "work",
  verifyCommand: "",
  verificationMode: "",
  verifyTimeoutSeconds: "",
};

export function GoalPanel({ sessionId, goal, viewer, sessionState, compactEmpty = false, onChange }: GoalPanelProps) {
  const client = useNiwa();
  const [liveGoal, setLiveGoal] = useState<SessionGoal | null | undefined>(goal);
  const [loaded, setLoaded] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [createExpanded, setCreateExpanded] = useState(!compactEmpty);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [form, setForm] = useState<CreateFormState>(EMPTY_FORM);
  const changedRef = useRef(onChange);
  changedRef.current = onChange;
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const previousSessionRef = useRef(sessionId);
  const previousGoalRef = useRef(goal);
  const liveGoalRef = useRef<SessionGoal | null | undefined>(liveGoal);
  const snapshotRevisionRef = useRef(0);
  const clearRevisionRef = useRef(0);
  const retiredIdsRef = useRef<Set<string>>(new Set());
  const readSeqRef = useRef(0);

  const canGet = viewerCan(viewer, "session.goal.get");
  const canCreate = viewerCan(viewer, "session.goal.create");
  const canPatch = viewerCan(viewer, "session.goal.patch");
  const canClear = viewerCan(viewer, "session.goal.clear");

  const current = liveGoal ?? null;

  /**
   * Apply a snapshot when it is not older than the shown one. A clear is newer than any snapshot
   * started before it; a same-goal snapshot only replaces a strictly older updatedAt. Retired
   * goal ids stay blocked across clears and replacements.
   */
  const applySnapshot = useCallback(
    (
      next: SessionGoal | null,
      source: "read" | "mutation" | "projection",
      requestRevision: number,
      requestClearRevision: number,
      target: SessionGoal | null = null,
    ): boolean => {
      const shown = liveGoalRef.current;
      let shownNewer = false;
      if (next === null) {
        if (source === "mutation" && target !== null) {
          if (shown !== null && shown !== undefined) {
            shownNewer = shown.goalId !== target.goalId || shown.updatedAt > target.updatedAt;
          }
        } else if (source === "read" && shown !== null && shown !== undefined) {
          shownNewer = snapshotRevisionRef.current !== requestRevision;
        }
      } else if (retiredIdsRef.current.has(next.goalId)) {
        shownNewer = true;
      } else if (shown === null) {
        shownNewer = source === "read" && clearRevisionRef.current !== requestClearRevision;
      } else if (shown !== undefined && shown.goalId === next.goalId) {
        shownNewer = shown.updatedAt > next.updatedAt;
      }
      if (shownNewer) return false;

      snapshotRevisionRef.current += 1;
      if (next === null) {
        clearRevisionRef.current += 1;
        if (shown !== null && shown !== undefined) retiredIdsRef.current.add(shown.goalId);
        if (target !== null) retiredIdsRef.current.add(target.goalId);
      } else if (shown !== null && shown !== undefined && shown.goalId !== next.goalId) {
        retiredIdsRef.current.add(shown.goalId);
      }
      liveGoalRef.current = next;
      setLiveGoal(next);
      if (source !== "projection") changedRef.current?.(next, source);
      return true;
    },
    [],
  );

  const load = useCallback(async () => {
    if (!canGet) {
      setLoaded(true);
      return;
    }
    const requestSession = sessionId;
    const requestRevision = snapshotRevisionRef.current;
    const requestClearRevision = clearRevisionRef.current;
    const requestSeq = ++readSeqRef.current;
    const current = () =>
      sessionRef.current === requestSession && readSeqRef.current === requestSeq;
    try {
      const response = await client.call<SessionGoalGetResponse>("session.goal.get", { session: sessionId });
      // A late reply must never overwrite a newer projection/clear or another session.
      if (!current()) return;
      const next = response?.goal ?? null;
      applySnapshot(next, "read", requestRevision, requestClearRevision);
      setUnsupported(false);
      setLoaded(true);
    } catch (err) {
      if (!current()) return;
      if (isUnsupportedError(err) || isUnavailableSessionError(err)) {
        // Unsupported harnesses, missing sessions, and callers denied goal access see no goal panel at all.
        setUnsupported(true);
      } else {
        setError(errorMessage(err));
      }
      setLoaded(true);
    }
  }, [applySnapshot, canGet, client, sessionId]);

  useEffect(() => {
    const sessionChanged = previousSessionRef.current !== sessionId;
    const previousGoal = previousGoalRef.current;
    previousSessionRef.current = sessionId;
    previousGoalRef.current = goal;

    if (sessionChanged) {
      snapshotRevisionRef.current += 1;
      retiredIdsRef.current = new Set();
      if (goal === null) clearRevisionRef.current += 1;
      liveGoalRef.current = goal;
      setLiveGoal(goal);
      setPending(null);
      setUnsupported(false);
      setCreateExpanded(!compactEmpty);
      setForm(EMPTY_FORM);
      setLoaded(false);
      setError(null);
      setReceipt(null);
    } else if (goal !== undefined) {
      // The session.get projection is the current snapshot: apply clears (null) and updates alike.
      setUnsupported(false);
      setLoaded(true);
      applySnapshot(goal, "projection", snapshotRevisionRef.current, clearRevisionRef.current);
      return;
    } else if (previousGoal !== undefined) {
      // The parent dropped its projection (session reset): drop the local goal and re-read.
      snapshotRevisionRef.current += 1;
      liveGoalRef.current = undefined;
      setLiveGoal(undefined);
      setPending(null);
      setUnsupported(false);
      setLoaded(false);
      setError(null);
      setReceipt(null);
    }

    // The session.get projection already carries the goal; only an absent projection needs one read.
    if (goal === undefined) void load();
    else setLoaded(true);
  }, [applySnapshot, canGet, goal, load, sessionId]);

  // The session screen refreshes session.get on live events, and its goal projection updates
  // this panel through the prop; no separate goal read is issued for unrelated session events.

  const run = useCallback(
    async (
      tag: string,
      action: string,
      input: Record<string, unknown>,
      done: (response: Record<string, unknown>) => { goal?: SessionGoal | null; receipt: string },
    ) => {
      if (pending !== null) return;
      const requestSession = sessionId;
      const requestRevision = snapshotRevisionRef.current;
      const requestClearRevision = clearRevisionRef.current;
      const requestGoal = liveGoalRef.current ?? null;
      setPending(tag);
      setError(null);
      setReceipt(null);
      try {
        const response = (await client.call<Record<string, unknown>>(action, input)) ?? {};
        if (sessionRef.current !== requestSession) return;
        const applied = done(response);
        let accepted = true;
        if (applied.goal !== undefined) {
          accepted = applySnapshot(applied.goal, "mutation", requestRevision, requestClearRevision, requestGoal);
        }
        setReceipt(applied.receipt);
        if (!accepted) void load();
      } catch (err) {
        if (sessionRef.current !== requestSession) return;
        setError(errorMessage(err));
      } finally {
        if (sessionRef.current === requestSession) setPending((current) => (current === tag ? null : current));
      }
    },
    [applySnapshot, client, load, pending, sessionId],
  );

  const pause = () =>
    run("pause", "session.goal.patch", { session: sessionId, status: "paused" }, (response) => ({
      goal: (response.goal as SessionGoal | undefined) ?? liveGoal,
      receipt: "Цель на паузе",
    }));

  const resume = () =>
    run("resume", "session.goal.patch", { session: sessionId, status: "active" }, (response) => ({
      goal: (response.goal as SessionGoal | undefined) ?? liveGoal,
      receipt: "Цель возобновлена",
    }));

  const extend = (preset: GoalPreset) =>
    run(`preset:${preset.id}`, "session.goal.patch", { session: sessionId, ...goalPresetPatchBudgets(preset, current) }, (response) => ({
      goal: (response.goal as SessionGoal | undefined) ?? liveGoal,
      receipt: `Пресет ${preset.label} применён`,
    }));

  const clear = () =>
    run("clear", "session.goal.clear", { session: sessionId }, () => ({
      goal: null,
      receipt: "Цель очищена",
    }));

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    const objective = form.objective.trim();
    if (objective === "" || pending !== null) return;
    const preset = GOAL_PRESETS.find((item) => item.id === form.preset) ?? GOAL_PRESETS[1]!;
    const verifyCommand = form.verifyCommand.trim();
    const timeoutText = form.verifyTimeoutSeconds.trim();
    let verifyTimeoutSeconds: number | undefined;
    if (timeoutText !== "") {
      const timeout = Number.parseInt(timeoutText, 10);
      if (!/^[0-9]+$/.test(timeoutText) || !Number.isSafeInteger(timeout) || timeout <= 0) {
        setError("Таймаут проверки должен быть положительным целым числом секунд");
        setReceipt(null);
        return;
      }
      verifyTimeoutSeconds = timeout;
    }
    const input: Record<string, unknown> = {
      session: sessionId,
      objective,
      ...goalPresetCreateBudgets(preset),
      ...(verifyCommand === "" ? {} : { verifyCommand }),
      ...(form.verificationMode === "" ? {} : { verificationMode: form.verificationMode }),
      ...(verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds }),
    };
    await run("create", "session.goal.create", input, (response) => {
      const created = (response.goal as SessionGoal | undefined) ?? null;
      setForm(EMPTY_FORM);
      return { goal: created, receipt: "Цель создана" };
    });
  };

  const canOfferCreate = canCreate && sessionState !== "ended" && !unsupported;
  const waitingFirstRead = current === null && goal === undefined && !loaded && canGet;
  const visible =
    current !== null || (!waitingFirstRead && (canOfferCreate || (canGet && loaded && !unsupported)));
  if (!visible) return null;

  const status = current === null ? undefined : goalStatusMeta(current.status);
  const reason = current === null ? undefined : goalStatusReasonLabel(current.statusReason);
  const waitLabel = current === null ? undefined : executionWaitLabel(current.executionWait ?? null);
  const lastVerification = current?.lastVerification ?? undefined;
  const preview = lastVerification?.commandCheck === undefined ? undefined : commandCheckPreview(lastVerification.commandCheck);
  const modeLabel = verificationModeLabel(current?.verificationMode ?? null);
  const tokenExhausted =
    current !== null &&
    current.status === "budget_limited" &&
    (current.statusReason?.reason === "token" ||
      (current.tokenBudget !== null && current.tokenBudget !== undefined && current.tokensUsed >= current.tokenBudget));
  const busy = pending !== null;

  return (
    <Card
      data-slot="session-goal-panel"
      className="flex max-h-[45%] min-w-0 shrink-0 flex-col gap-2 overflow-y-auto border-b p-3 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Цель сессии</span>
        {current === null && canOfferCreate && compactEmpty && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-slot="goal-create-toggle"
            aria-expanded={createExpanded}
            className="ml-auto"
            onClick={() => setCreateExpanded((open) => !open)}
          >
            {createExpanded ? "Скрыть форму" : "Задать цель"}
          </Button>
        )}
        {current !== null && status !== undefined && (
          <>
            <Badge data-slot="goal-status" variant={status.badgeVariant}>
              {status.label}
            </Badge>
            <span data-slot="goal-status-reason" className="text-muted-foreground">
              {reason ?? ""}
            </span>
          </>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {current !== null && canPatch && goalCanPause(current) && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-slot="goal-pause"
              disabled={busy}
              onClick={() => void pause()}
            >
              Пауза
            </Button>
          )}
          {current !== null && canPatch && goalCanResume(current) && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-slot="goal-resume"
              disabled={busy}
              onClick={() => void resume()}
            >
              {current.status === "paused" ? "Продолжить" : "Возобновить"}
            </Button>
          )}
          {current !== null && canClear && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-slot="goal-clear"
              disabled={busy}
              onClick={() => void clear()}
            >
              Очистить
            </Button>
          )}
        </div>
      </div>

      {current !== null && (
        <>
          <p data-slot="goal-objective" className="whitespace-pre-wrap wrap-anywhere text-sm text-foreground">
            {current.objective}
          </p>

          <div data-slot="goal-usage" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
            {goalUsageLines(current).map((line) => (
              <span key={line.key} data-slot={`goal-usage-${line.key}`} className="tabular-nums">
                {line.label}: {line.text}
                {line.percent === undefined ? "" : ` · ${line.percent}%`}
              </span>
            ))}
          </div>

          {waitLabel !== undefined && (
            <Alert data-slot="goal-wait">
              Ожидание выполнения: {waitLabel}
              {current.executionWait?.sinceMs !== undefined
                ? ` · с ${new Date(current.executionWait.sinceMs).toLocaleTimeString()}`
                : ""}
            </Alert>
          )}

          {(current.verifyCommand !== null && current.verifyCommand !== undefined) || modeLabel !== undefined ? (
            <div data-slot="goal-verification-policy" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
              {current.verifyCommand !== null && current.verifyCommand !== undefined && (
                <span>
                  Команда проверки: <code className="font-mono text-foreground">{current.verifyCommand}</code>
                </span>
              )}
              {modeLabel !== undefined && <span>Режим проверки: {modeLabel}</span>}
              {current.verifyTimeoutSeconds !== null && current.verifyTimeoutSeconds !== undefined && (
                <span>Таймаут проверки: {formatGoalSeconds(current.verifyTimeoutSeconds)}</span>
              )}
            </div>
          ) : null}

          {lastVerification !== undefined && (
            <div data-slot="goal-verification" className="flex min-w-0 flex-col gap-1 rounded-md border p-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">Последняя проверка</span>
                <Badge
                  data-slot="goal-verification-verdict"
                  variant={lastVerification.verdict === "met" ? "secondary" : "outline"}
                >
                  {verificationVerdictLabel(lastVerification.verdict)}
                </Badge>
                <span className="text-muted-foreground">
                  {verificationBackendLabel(lastVerification.backend)}
                  {lastVerification.notMetStreak !== undefined
                    ? ` · неудач подряд: ${lastVerification.notMetStreak}`
                    : ""}
                </span>
              </div>
              {lastVerification.reason !== undefined && lastVerification.reason !== "" && (
                <p data-slot="goal-verification-reason" className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                  {lastVerification.reason}
                </p>
              )}
              {lastVerification.missing !== undefined && lastVerification.missing.length > 0 && (
                <ul data-slot="goal-verification-missing" className="list-disc pl-4 text-muted-foreground">
                  {lastVerification.missing.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              )}
              {lastVerification.commandCheck !== undefined && (
                <div data-slot="goal-command-check" className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <code data-slot="goal-command" className="font-mono text-foreground">
                      {lastVerification.commandCheck.command}
                    </code>
                    <span data-slot="goal-command-summary" className="text-muted-foreground">
                      {commandCheckSummary(lastVerification.commandCheck)}
                    </span>
                  </div>
                  {preview?.excerpt !== undefined && (
                    <pre
                      data-slot="goal-command-output"
                      className="max-h-40 overflow-auto rounded-md border bg-muted px-2 py-1.5 font-mono text-[11px] whitespace-pre-wrap wrap-anywhere"
                    >
                      <code>{preview.excerpt}</code>
                    </pre>
                  )}
                  {preview?.truncated === true && preview.truncationNote !== undefined && (
                    <p data-slot="goal-command-truncation" className="text-state-decision">
                      {preview.truncationNote}
                    </p>
                  )}
                  {preview?.fullOutputRef !== undefined && (
                    <p data-slot="goal-full-output-ref" className="min-w-0 wrap-anywhere text-muted-foreground">
                      Полный вывод: <code className="font-mono text-foreground">{preview.fullOutputRef}</code>
                    </p>
                  )}
                  {preview?.readFull !== undefined && (
                    <p data-slot="goal-read-full" className="min-w-0 wrap-anywhere text-muted-foreground">
                      Как получить полностью: <code className="font-mono text-foreground">{preview.readFull}</code>
                    </p>
                  )}
                  {preview?.readHint !== undefined && (
                    <p data-slot="goal-read-hint" className="min-w-0 wrap-anywhere text-muted-foreground">
                      Подсказка: <code className="font-mono text-foreground">{preview.readHint}</code>
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {canPatch && goalCanExtend(current) && (
            <div data-slot="goal-presets" className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">Продлить:</span>
              {GOAL_PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  size="xs"
                  variant="outline"
                  data-slot="goal-preset"
                  data-preset={preset.id}
                  title={preset.summary}
                  disabled={busy}
                  onClick={() => void extend(preset)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
          )}
        </>
      )}

      {current === null && canOfferCreate && (!compactEmpty || createExpanded) && (
        <form data-slot="goal-create-form" className="flex min-w-0 flex-col gap-2" onSubmit={create}>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-foreground">Новая цель</span>
            <Textarea
              aria-label="Цель сессии"
              name="objective"
              rows={2}
              value={form.objective}
              placeholder="Что сессия должна довести до конца?"
              onChange={(event) => setForm((prev) => ({ ...prev, objective: event.target.value }))}
            />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">Пресет</span>
              <select
                aria-label="Пресет цели"
                data-slot="goal-preset-select"
                value={form.preset}
                onChange={(event) => setForm((prev) => ({ ...prev, preset: event.target.value as GoalPreset["id"] }))}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                {GOAL_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label} — {preset.summary}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">Команда проверки (необязательно)</span>
              <Input
                aria-label="Команда проверки"
                name="verifyCommand"
                value={form.verifyCommand}
                placeholder="bun test"
                onChange={(event) => setForm((prev) => ({ ...prev, verifyCommand: event.target.value }))}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">Режим проверки</span>
              <select
                aria-label="Режим проверки"
                value={form.verificationMode}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, verificationMode: event.target.value as CreateFormState["verificationMode"] }))
                }
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">По умолчанию</option>
                <option value="none">Без проверяющего</option>
                <option value="evaluator">Оценщик</option>
                <option value="subagent">Субагент</option>
              </select>
            </label>
            <label className="flex w-24 flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">Таймаут, с</span>
              <Input
                aria-label="Таймаут проверки, секунды"
                name="verifyTimeoutSeconds"
                inputMode="numeric"
                value={form.verifyTimeoutSeconds}
                placeholder="120"
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, verifyTimeoutSeconds: event.target.value.replace(/[^0-9]/g, "") }))
                }
              />
            </label>
            <Button
              type="submit"
              size="sm"
              data-slot="goal-create"
              disabled={busy || form.objective.trim() === ""}
            >
              Создать цель
            </Button>
          </div>
        </form>
      )}

      {tokenExhausted && (
        <p data-slot="goal-token-hint" className="text-muted-foreground">
          Лимит токенов исчерпан: пресет Unlimited снимает лимит токенов, а также лимиты времени и ходов.
        </p>
      )}

      {error !== null && (
        <Alert data-slot="goal-error" role="alert">
          {error}
        </Alert>
      )}
      {receipt !== null && (
        <p data-slot="goal-receipt" role="status" className="text-muted-foreground">
          {receipt}
        </p>
      )}
    </Card>
  );
}

/** A compact goal line for a session list row or card. */
export function GoalSummaryBadge({ goal }: { goal: SessionGoal | null | undefined }) {
  if (goal === null || goal === undefined) return null;
  const meta = goalStatusMeta(goal.status);
  const summary = formatGoalSummary(goal);
  return (
    <Badge data-slot="session-goal-badge" variant={meta.badgeVariant} title={summary}>
      Цель: {meta.label}
    </Badge>
  );
}
