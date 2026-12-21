// Session Goal presets, labels, command-check output pointers and Cockpit goal controls.

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";

import {
  NiwaProvider,
  formatTarget,
  parseTarget,
  type ChangeNotice,
  type NavigationController,
  type NiwaClient,
  type Target,
  type ViewerSummary,
} from "@niwa-labs/ui";

import {
  GOAL_PRESETS,
  GoalPanel,
  SessionDetailScreen,
  commandCheckPreview,
  commandCheckSummary,
  executionWaitLabel,
  formatGoalSeconds,
  formatGoalSummary,
  goalPresetCreateBudgets,
  goalPresetPatchBudgets,
  goalPromptForPreset,
  goalStatusMeta,
  goalStatusReasonLabel,
  goalUsageLines,
  verificationBackendLabel,
  verificationModeLabel,
  verificationVerdictLabel,
  type GoalCommandCheck,
  type SessionGoal,
} from "../src/ui/index.tsx";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let createRootFn: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({
    url: "http://localhost:4000/",
    settings: { disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // Another test file can load react-dom/client before DOM globals exist; clear cached react-dom
  // modules so createRoot binds to this file's DOM and real form events reach React.
  const req = createRequire(import.meta.url);
  for (const key of Object.keys(req.cache)) {
    if (key.includes("react-dom")) delete req.cache[key];
  }
  ({ createRoot: createRootFn } = await import("react-dom/client"));
});

afterAll(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  await GlobalRegistrator.unregister();
});

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(async () => {
  for (const item of mounted.splice(0)) {
    await act(async () => {
      item.root.unmount();
    });
    item.container.remove();
  }
});

function selectOption(select: HTMLSelectElement, value: string): void {
  const view = select.ownerDocument.defaultView;
  const EventCtor = view?.Event ?? Event;
  const proto = view?.HTMLSelectElement?.prototype ?? Object.getPrototypeOf(select);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new EventCtor("input", { bubbles: true }));
  select.dispatchEvent(new EventCtor("change", { bubbles: true }));
}

function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const view = field.ownerDocument.defaultView;
  const EventCtor = view?.Event ?? Event;
  const proto =
    field.tagName === "TEXTAREA"
      ? (view?.HTMLTextAreaElement?.prototype ?? Object.getPrototypeOf(field))
      : (view?.HTMLInputElement?.prototype ?? Object.getPrototypeOf(field));
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(field, value);
  field.dispatchEvent(new EventCtor("input", { bubbles: true }));
  field.dispatchEvent(new EventCtor("change", { bubbles: true }));
}

type CallHandler = (action: string, input: Record<string, unknown>) => unknown | Promise<unknown>;

function createHarness(opts: { viewer?: Partial<ViewerSummary>; onCall?: CallHandler } = {}) {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(notice: ChangeNotice) => void>>();
  const visited: string[] = [];
  const viewer: ViewerSummary = {
    principal: { kind: "owner", id: "web" },
    audience: "owner",
    isOwner: true,
    capabilities: [],
    allowedActions: [],
    ...opts.viewer,
  };
  const client: NiwaClient = {
    viewer: async () => viewer,
    call: async <O = unknown, I = Record<string, unknown>>(action: string, input?: I): Promise<O> => {
      const record = (input ?? {}) as Record<string, unknown>;
      calls.push({ action, input: record });
      return (await opts.onCall?.(action, record)) as O;
    },
    read: async () => ({ items: [] }),
    on: (topic, fn) => {
      let set = listeners.get(topic);
      if (!set) {
        set = new Set();
        listeners.set(topic, set);
      }
      set.add(fn);
      return () => {
        set?.delete(fn);
      };
    },
    state: {
      get: async () => null,
      set: async (key) => ({ key, version: "1" }),
      delete: async () => ({ deleted: false }),
      list: async () => ({ items: [] }),
      on: () => () => {},
    },
    files: {
      list: async () => ({ items: [] }),
      upload: async (name) => ({ name, size: 0 }),
      read: async () => ({ data: new Uint8Array(), size: 0 }),
      delete: async () => ({ deleted: false }),
    },
    workflows: {
      start: async () => ({ runId: "run-1" }),
      inspect: async () => ({}),
    },
    sessions: {
      start: async () => ({ sessionId: "s-1" }),
      send: async () => ({}),
      read: async () => ({ items: [] }),
      stream: () => () => {},
    },
    requests: {
      open: async () => ({ items: [] }),
      review: async () => {},
    },
    ui: {
      theme: () => ({ mode: "system", resolved: "dark" }),
      onTheme: () => () => {},
      navigate: (to: Target | string) => {
        visited.push(typeof to === "string" ? formatTarget(parseTarget(to)) : formatTarget(to));
      },
      discuss: async () => {},
    },
    report: async () => {},
  };
  const navigation: NavigationController = {
    current: null,
    navigate: (to) => {
      visited.push(typeof to === "string" ? formatTarget(parseTarget(to)) : formatTarget(to));
    },
    back: () => {},
  };

  async function mount(node: ReactNode): Promise<{
    container: HTMLElement;
    update: (next: ReactNode) => Promise<void>;
  }> {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRootFn(container);
    mounted.push({ root, container });
    const paint = async (next: ReactNode) => {
      await act(async () => {
        root.render(createElement(NiwaProvider, { client, navigation }, next));
      });
      await act(async () => {
        await Bun.sleep(20);
      });
    };
    await paint(node);
    return { container, update: paint };
  }
  async function render(node: ReactNode): Promise<HTMLElement> {
    return (await mount(node)).container;
  }
  function emit(topic: string, notice?: ChangeNotice): void {
    for (const fn of listeners.get(topic) ?? []) fn(notice ?? { topic, at: Date.now() });
  }
  return { calls, client, emit, mount, render, visited, viewer };
}

const BASE_GOAL: SessionGoal = {
  goalId: "goal-1",
  sessionId: "s-1",
  objective: "Довести поддержку целей до конца",
  status: "active",
  statusReason: null,
  createdAt: 1_000,
  updatedAt: 2_000,
  tokensUsed: 120_000,
  turnsUsed: 8,
  timeUsedSeconds: 900,
  tokenBudget: 1_000_000,
  turnBudget: 50,
  timeBudgetSeconds: 7_200,
  verifyCommand: "bun test",
  verifyTimeoutSeconds: 120,
  verificationMode: "evaluator",
  lastVerification: {
    backend: "command",
    verdict: "not_met",
    reason: "Проверка не прошла",
    missing: ["пройденный тест целей"],
    notMetStreak: 2,
    at: 3_000,
    commandCheck: {
      command: "bun test",
      exitCode: 1,
      timedOut: false,
      durationMs: 1_250,
      passed: false,
      outputExcerpt: "FAIL goal.test.ts",
      fullOutputRef: "artifact:goal-check/full-output-1",
      totalBytes: 4096,
      readHint: "niwa records read artifact:goal-check/full-output-1",
    },
  },
  hasKickoffAttachments: false,
  executionWait: null,
};

describe("Session Goal presets and formatting", () => {
  test("six operator presets carry the exact time and turn budgets", () => {
    expect(GOAL_PRESETS.map((preset) => [preset.id, preset.label, preset.timeBudgetSeconds, preset.turnBudget])).toEqual([
      ["quick", "Quick", 1800, 15],
      ["work", "Work", 7200, 50],
      ["night", "Night", 43200, 200],
      ["day", "Day", 86400, 400],
      ["marathon", "Marathon", 172800, 800],
      ["unlimited", "Unlimited", null, null],
    ]);
    expect(goalPresetCreateBudgets(GOAL_PRESETS[2]!)).toEqual({ timeBudgetSeconds: 43200, turnBudget: 200 });
    expect(goalPresetCreateBudgets(GOAL_PRESETS[5]!)).toEqual({});
    // Extending adds the preset to max(existing finite cap, used), never shrinks, and keeps
    // unlimited dimensions unlimited; Unlimited clears every cap including tokens.
    const exhausted: SessionGoal = {
      ...BASE_GOAL,
      status: "budget_limited",
      statusReason: { status: "budget_limited", reason: "main_turn" },
      turnBudget: 50,
      turnsUsed: 50,
      timeBudgetSeconds: 7200,
      timeUsedSeconds: 900,
    };
    expect(goalPresetPatchBudgets(GOAL_PRESETS[0]!, exhausted)).toEqual({
      timeBudgetSeconds: 9000,
      turnBudget: 65,
    });
    expect(
      goalPresetPatchBudgets(GOAL_PRESETS[0]!, { ...exhausted, timeBudgetSeconds: null, timeUsedSeconds: 1234 }),
    ).toEqual({ timeBudgetSeconds: null, turnBudget: 65 });
    expect(goalPresetPatchBudgets(GOAL_PRESETS[5]!, exhausted)).toEqual({
      tokenBudget: null,
      turnBudget: null,
      timeBudgetSeconds: null,
    });
    expect(GOAL_PRESETS[5]!.summary).toContain("токенов");
    expect(goalPromptForPreset(GOAL_PRESETS[0]!, "  Finish the release  ")).toEqual({
      objective: "Finish the release",
      timeBudgetSeconds: 1800,
      turnBudget: 15,
    });
    expect(goalPromptForPreset(GOAL_PRESETS[5]!, "Ship")).toEqual({ objective: "Ship" });
    // Budgets alone (or an empty object) let the host infer the goal objective from the prompt.
    expect(goalPromptForPreset(GOAL_PRESETS[0]!, "   ")).toEqual({ timeBudgetSeconds: 1800, turnBudget: 15 });
    expect(goalPromptForPreset(GOAL_PRESETS[5]!, "   ")).toEqual({});
  });

  test("status, reasons and execution waits have readable labels and preserve unknown futures", () => {
    expect(goalStatusMeta("active")).toMatchObject({ label: "Активна", ring: "running" });
    expect(goalStatusMeta("paused").label).toBe("Пауза");
    expect(goalStatusMeta("blocked").label).toBe("Заблокирована");
    expect(goalStatusMeta("complete").label).toBe("Завершена");
    expect(goalStatusMeta("budget_limited").label).toBe("Лимит бюджета");
    expect(goalStatusMeta("usage_limited").label).toBe("Лимит провайдера");
    expect(goalStatusMeta("future_state").label).toContain("future_state");

    expect(goalStatusReasonLabel({ status: "paused", reason: "restarted" })).toBe("Сессия перезапущена");
    expect(goalStatusReasonLabel({ status: "complete", reason: "verifier_met" })).toBe("Проверка пройдена");
    expect(goalStatusReasonLabel({ status: "budget_limited", reason: "token" })).toBe("Лимит токенов");
    expect(goalStatusReasonLabel({ status: "paused", reason: "future_new_reason" })).toBe("Причина: future_new_reason");
    expect(goalStatusReasonLabel("paused:user_requested")).toBe("Запрошено пользователем");
    expect(goalStatusReasonLabel(null)).toBeUndefined();

    expect(executionWaitLabel({ reason: "questionnaire", sinceMs: 1 })).toBe("Ожидание ответа на вопросы");
    expect(executionWaitLabel({ reason: "permission", sinceMs: 1 })).toBe("Ожидание разрешения");
    expect(executionWaitLabel({ reason: "plan", sinceMs: 1 })).toBe("Ожидание утверждения плана");
    expect(executionWaitLabel({ reason: "required_background", sinceMs: 1 })).toBe("Ожидание фоновой задачи");
    expect(executionWaitLabel({ reason: "automation_owner_conflict", sinceMs: 1 })).toBe("Конфликт владельца автоматизации");
    expect(executionWaitLabel({ reason: "dependency_unavailable", sinceMs: 1 })).toBe("Зависимость недоступна");
    expect(executionWaitLabel({ reason: "verification", sinceMs: 1 })).toBe("Ожидание проверки");
    expect(executionWaitLabel({ reason: "unknown", sinceMs: 1 })).toBe("Причина неизвестна");
    expect(executionWaitLabel({ reason: "future_wait", sinceMs: 1 })).toBe("Ожидание (future_wait)");
    expect(executionWaitLabel(null)).toBeUndefined();
  });

  test("usage lines show used and capped budgets, unlimited caps and percentages", () => {
    expect(formatGoalSeconds(45)).toBe("45с");
    expect(formatGoalSeconds(30 * 60)).toBe("30м");
    expect(formatGoalSeconds(12 * 3600)).toBe("12ч 00м");
    expect(goalUsageLines(BASE_GOAL)).toEqual([
      { key: "time", label: "Время", text: "15м / 2ч 00м", percent: 13 },
      { key: "turns", label: "Ходы", text: "8 / 50", percent: 16 },
      { key: "tokens", label: "Токены", text: "120k / 1M", percent: 12 },
    ]);
    const unlimited = goalUsageLines({
      ...BASE_GOAL,
      tokenBudget: null,
      turnBudget: null,
      timeBudgetSeconds: null,
    });
    expect(unlimited.map((line) => line.text)).toEqual(["15м / ∞", "8 / ∞", "120k / ∞"]);
    expect(unlimited.every((line) => line.percent === undefined)).toBe(true);
    expect(formatGoalSummary({ ...BASE_GOAL, status: "paused", statusReason: { status: "paused", reason: "restarted" } }))
      .toContain("Пауза (Сессия перезапущена)");
  });

  test("verification labels cover verdicts, backends and modes", () => {
    expect(verificationVerdictLabel("met")).toBe("Выполнено");
    expect(verificationVerdictLabel("not_met")).toBe("Не выполнено");
    expect(verificationVerdictLabel("impossible")).toBe("Невозможно выполнить");
    expect(verificationVerdictLabel("inconclusive")).toBe("Неубедительно");
    expect(verificationVerdictLabel("future")).toBe("future");
    expect(verificationBackendLabel("command")).toBe("Команда");
    expect(verificationBackendLabel("evaluator")).toBe("Оценщик");
    expect(verificationBackendLabel("subagent")).toBe("Субагент");
    expect(verificationModeLabel("none")).toBe("Без проверяющего");
    expect(verificationModeLabel(null)).toBeUndefined();
  });

  test("command-check previews keep fullOutputRef verbatim and annotate truncation with size and pointer", () => {
    const check = BASE_GOAL.lastVerification!.commandCheck!;
    const preview = commandCheckPreview(check);
    expect(preview.excerpt).toBe("FAIL goal.test.ts");
    expect(preview.truncated).toBe(true);
    expect(preview.total).toBe(4096);
    expect(preview.unit).toBe("Б");
    expect(preview.fullOutputRef).toBe("artifact:goal-check/full-output-1");
    expect(preview.truncationNote).toContain("4096");
    expect(preview.truncationNote).toContain("artifact:goal-check/full-output-1");
    expect(commandCheckSummary(check)).toBe("не пройдена · код 1 · 1250 мс");

    const charsOnly: GoalCommandCheck = {
      command: "bun test",
      exitCode: 0,
      timedOut: false,
      durationMs: 20,
      passed: true,
      outputExcerpt: "ok",
      fullOutputRef: "artifact:chars",
      totalChars: 9000,
      readFull: "niwa records read artifact:chars",
    };
    const charsPreview = commandCheckPreview(charsOnly);
    expect(charsPreview.unit).toBe("симв.");
    expect(charsPreview.truncationNote).toContain("9000");
    expect(charsPreview.truncationNote).toContain("artifact:chars");
    expect(charsPreview.readFull).toBe("niwa records read artifact:chars");

    const full = commandCheckPreview({
      command: "true",
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      passed: true,
    });
    expect(full.truncated).toBe(false);
    expect(full.truncationNote).toBeUndefined();
    expect(commandCheckSummary({ ...charsOnly, exitCode: null, timedOut: true })).toBe("пройдена · таймаут · 20 мс");
  });
});

describe("Cockpit Session Goal panel", () => {
  test("renders status, limits, execution wait, verification and full output reference", async () => {
    const harness = createHarness({
      onCall: (action) => (action === "session.goal.get" ? { goal: BASE_GOAL } : {}),
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );

    expect(harness.calls.map((call) => call.action)).toEqual(["session.goal.get"]);
    expect(container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Активна");
    expect(container.querySelector('[data-slot="goal-objective"]')?.textContent).toContain("Довести поддержку целей");
    expect(container.querySelector('[data-slot="goal-usage-time"]')?.textContent).toBe("Время: 15м / 2ч 00м · 13%");
    expect(container.querySelector('[data-slot="goal-usage-turns"]')?.textContent).toBe("Ходы: 8 / 50 · 16%");
    expect(container.querySelector('[data-slot="goal-usage-tokens"]')?.textContent).toBe("Токены: 120k / 1M · 12%");
    expect(container.querySelector('[data-slot="goal-verification-policy"]')?.textContent).toContain("bun test");
    expect(container.querySelector('[data-slot="goal-verification-verdict"]')?.textContent).toBe("Не выполнено");
    expect(container.querySelector('[data-slot="goal-command"]')?.textContent).toBe("bun test");
    expect(container.querySelector('[data-slot="goal-command-summary"]')?.textContent).toBe("не пройдена · код 1 · 1250 мс");
    expect(container.querySelector('[data-slot="goal-command-output"]')?.textContent).toBe("FAIL goal.test.ts");
    // No silent truncation: total size and explicit read-full pointer beside the excerpt.
    expect(container.querySelector('[data-slot="goal-command-truncation"]')?.textContent).toContain("4096");
    expect(container.querySelector('[data-slot="goal-command-truncation"]')?.textContent).toContain(
      "artifact:goal-check/full-output-1",
    );
    expect(container.querySelector('[data-slot="goal-full-output-ref"]')?.textContent).toContain(
      "artifact:goal-check/full-output-1",
    );
    expect(container.querySelector('[data-slot="goal-read-hint"]')?.textContent).toContain(
      "niwa records read artifact:goal-check/full-output-1",
    );
    // Pause is offered for an active goal; resume is not.
    expect(container.querySelector('[data-slot="goal-pause"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="goal-resume"]')).toBeNull();
    expect(container.querySelector('[data-slot="goal-presets"]')).toBeNull();
  });

  test("shows execution waits and paused(restarted) with an explicit resume action", async () => {
    const paused: SessionGoal = {
      ...BASE_GOAL,
      status: "paused",
      statusReason: { status: "paused", reason: "restarted" },
      executionWait: { reason: "questionnaire", sinceMs: 1_700_000_000_000 },
      lastVerification: undefined,
    };
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.goal.get") return { goal: paused };
        if (action === "session.goal.patch") return { goal: { ...paused, status: "active", statusReason: null, executionWait: null } };
        return {};
      },
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    expect(container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");
    expect(container.querySelector('[data-slot="goal-status-reason"]')?.textContent).toBe("Сессия перезапущена");
    expect(container.querySelector('[data-slot="goal-wait"]')?.textContent).toContain("Ожидание ответа на вопросы");
    const resume = container.querySelector<HTMLButtonElement>('[data-slot="goal-resume"]')!;
    expect(resume.textContent).toBe("Продолжить");
    await act(async () => {
      resume.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(harness.calls.at(-1)).toEqual({ action: "session.goal.patch", input: { session: "s-1", status: "active" } });
    expect(container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Цель возобновлена");
    expect(container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Активна");
  });

  test("pause, all six extend presets and clear call the four operator actions", async () => {
    let current: SessionGoal | null = BASE_GOAL;
    const patchInputs: Array<Record<string, unknown>> = [];
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.goal.get") return { goal: current };
        if (action === "session.goal.patch") {
          patchInputs.push(input);
          current = {
            ...(current ?? BASE_GOAL),
            ...(typeof input.status === "string" ? { status: input.status as SessionGoal["status"] } : {}),
            ...(input.turnBudget !== undefined ? { turnBudget: input.turnBudget as number | null } : {}),
            ...(input.timeBudgetSeconds !== undefined
              ? { timeBudgetSeconds: input.timeBudgetSeconds as number | null }
              : {}),
            ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget as number | null } : {}),
            updatedAt: (current?.updatedAt ?? 0) + 1,
          };
          return { goal: current };
        }
        if (action === "session.goal.clear") {
          current = null;
          return { cleared: true };
        }
        return {};
      },
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-slot="goal-pause"]')!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(patchInputs[0]).toEqual({ session: "s-1", status: "paused" });
    expect(container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");

    // Presets appear once a paused target is extendable.
    const presetButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="goal-preset"]')];
    expect(presetButtons.map((button) => button.getAttribute("data-preset"))).toEqual([
      "quick",
      "work",
      "night",
      "day",
      "marathon",
      "unlimited",
    ]);
    await act(async () => {
      presetButtons.find((button) => button.getAttribute("data-preset") === "marathon")!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(patchInputs[1]).toEqual({ session: "s-1", timeBudgetSeconds: 180000, turnBudget: 850 });
    expect(container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Пресет Marathon применён");

    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[data-slot="goal-preset"]')]
        .find((button) => button.getAttribute("data-preset") === "unlimited")!
        .click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(patchInputs[2]).toEqual({
      session: "s-1",
      tokenBudget: null,
      turnBudget: null,
      timeBudgetSeconds: null,
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-slot="goal-clear"]')!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(harness.calls.at(-1)).toEqual({ action: "session.goal.clear", input: { session: "s-1" } });
    expect(container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Цель очищена");
    // With the goal gone the create form is offered to an owner.
    expect(container.querySelector('[data-slot="goal-create-form"]')).not.toBeNull();
  });

  test("creates a goal with a preset, verification policy and objective", async () => {
    const createInputs: Array<Record<string, unknown>> = [];
    let current: SessionGoal | null = null;
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.goal.get") return { goal: current };
        if (action === "session.goal.create") {
          createInputs.push(input);
          current = {
            ...BASE_GOAL,
            goalId: "goal-2",
            objective: String(input.objective),
            status: "active",
            statusReason: null,
            timeBudgetSeconds: (input.timeBudgetSeconds as number | null) ?? null,
            turnBudget: (input.turnBudget as number | null) ?? null,
            verifyCommand: (input.verifyCommand as string | null) ?? null,
            verificationMode: (input.verificationMode as string | null) ?? null,
            verifyTimeoutSeconds: (input.verifyTimeoutSeconds as number | null) ?? null,
            lastVerification: undefined,
          };
          return { goal: current };
        }
        return {};
      },
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const form = container.querySelector<HTMLFormElement>('[data-slot="goal-create-form"]')!;
    expect(form).not.toBeNull();
    const presetSelect = form.querySelector<HTMLSelectElement>('[data-slot="goal-preset-select"]')!;
    expect([...presetSelect.options].map((option) => option.value)).toEqual([
      "quick",
      "work",
      "night",
      "day",
      "marathon",
      "unlimited",
    ]);
    await act(async () => {
      setFieldValue(form.querySelector<HTMLTextAreaElement>('textarea[name="objective"]')!, "Собрать релиз");
      selectOption(presetSelect, "night");
      setFieldValue(form.querySelector<HTMLInputElement>('input[name="verifyCommand"]')!, "bun test");
      selectOption(form.querySelector<HTMLSelectElement>('select[aria-label="Режим проверки"]')!, "subagent");
      setFieldValue(form.querySelector<HTMLInputElement>('input[name="verifyTimeoutSeconds"]')!, "300");
    });
    await act(async () => {
      form.querySelector<HTMLButtonElement>('[data-slot="goal-create"]')!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(createInputs).toEqual([
      {
        session: "s-1",
        objective: "Собрать релиз",
        timeBudgetSeconds: 43200,
        turnBudget: 200,
        verifyCommand: "bun test",
        verificationMode: "subagent",
        verifyTimeoutSeconds: 300,
      },
    ]);
    expect(container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Активна");
    expect(container.querySelector('[data-slot="goal-objective"]')?.textContent).toBe("Собрать релиз");
    expect(container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Цель создана");
  });

  test("operator-only controls are never offered to a viewer without the goal actions", async () => {
    const harness = createHarness({
      viewer: { isOwner: false, audience: "delegate", allowedActions: ["session.goal.get"] },
      onCall: (action) => (action === "session.goal.get" ? { goal: BASE_GOAL } : {}),
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    expect(container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Активна");
    expect(container.querySelector('[data-slot="goal-pause"]')).toBeNull();
    expect(container.querySelector('[data-slot="goal-resume"]')).toBeNull();
    expect(container.querySelector('[data-slot="goal-clear"]')).toBeNull();
    expect(container.querySelector('[data-slot="goal-presets"]')).toBeNull();
    expect(container.querySelector('[data-slot="goal-create-form"]')).toBeNull();
  });

  test("a viewer without goal access sees no panel and no calls; unsupported harnesses stay hidden", async () => {
    const hidden = createHarness({
      viewer: { isOwner: false, audience: "delegate", allowedActions: ["session.get"] },
    });
    const hiddenContainer = await hidden.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: hidden.viewer,
        sessionState: "idle",
      }),
    );
    expect(hiddenContainer.querySelector('[data-slot="session-goal-panel"]')).toBeNull();
    expect(hidden.calls).toEqual([]);

    const unsupportedHarness = createHarness({
      onCall: (action) => {
        if (action === "session.goal.get") {
          throw Object.assign(new Error("harness does not support control.goal"), { code: "unsupported" });
        }
        return {};
      },
    });
    const unsupportedContainer = await unsupportedHarness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: unsupportedHarness.viewer,
        sessionState: "idle",
      }),
    );
    expect(unsupportedHarness.calls.map((call) => call.action)).toEqual(["session.goal.get"]);
    expect(unsupportedContainer.querySelector('[data-slot="session-goal-panel"]')).toBeNull();

    const deniedHarness = createHarness({
      viewer: { isOwner: false, audience: "delegate", allowedActions: ["session.goal.get"] },
      onCall: (action) => {
        if (action === "session.goal.get") {
          throw Object.assign(new Error("session.goal.get is not allowed"), { code: "denied" });
        }
        return {};
      },
    });
    const deniedContainer = await deniedHarness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: deniedHarness.viewer,
        sessionState: "idle",
      }),
    );
    expect(deniedContainer.querySelector('[data-slot="session-goal-panel"]')).toBeNull();
    expect(deniedContainer.querySelector('[data-slot="goal-error"]')).toBeNull();
  });

  test("budget_limited offers resume, presets and clear; complete is terminal", async () => {
    const limited: SessionGoal = {
      ...BASE_GOAL,
      status: "budget_limited",
      statusReason: { status: "budget_limited", reason: "main_turn" },
      executionWait: null,
      lastVerification: undefined,
    };
    const limitedHarness = createHarness({
      onCall: (action) => (action === "session.goal.get" ? { goal: limited } : {}),
    });
    const limitedContainer = await limitedHarness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: limitedHarness.viewer,
        sessionState: "idle",
      }),
    );
    expect(limitedContainer.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Лимит бюджета");
    expect(limitedContainer.querySelector('[data-slot="goal-status-reason"]')?.textContent).toBe("Лимит ходов");
    expect(limitedContainer.querySelector('[data-slot="goal-pause"]')).toBeNull();
    expect(limitedContainer.querySelector('[data-slot="goal-resume"]')?.textContent).toBe("Возобновить");
    expect(limitedContainer.querySelectorAll('[data-slot="goal-preset"]').length).toBe(6);
    expect(limitedContainer.querySelector('[data-slot="goal-clear"]')).not.toBeNull();

    const complete: SessionGoal = {
      ...BASE_GOAL,
      status: "complete",
      statusReason: { status: "complete", reason: "verifier_met" },
      lastVerification: undefined,
      executionWait: null,
    };
    const completeHarness = createHarness({
      onCall: (action) => (action === "session.goal.get" ? { goal: complete } : {}),
    });
    const completeContainer = await completeHarness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: completeHarness.viewer,
        sessionState: "idle",
      }),
    );
    expect(completeContainer.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Завершена");
    expect(completeContainer.querySelector('[data-slot="goal-status-reason"]')?.textContent).toBe("Проверка пройдена");
    expect(completeContainer.querySelector('[data-slot="goal-pause"]')).toBeNull();
    expect(completeContainer.querySelector('[data-slot="goal-resume"]')).toBeNull();
    expect(completeContainer.querySelector('[data-slot="goal-presets"]')).toBeNull();
    expect(completeContainer.querySelector('[data-slot="goal-clear"]')).not.toBeNull();
  });

  test("uses the session.get goal projection without separate live goal reads", async () => {
    let reads = 0;
    const harness = createHarness({
      onCall: (action) => {
        if (action === "session.goal.get") {
          reads += 1;
          return { goal: { ...BASE_GOAL, objective: "Обновлённая цель" } };
        }
        return {};
      },
    });
    const view = await harness.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: BASE_GOAL,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    expect(reads).toBe(0);
    expect(harness.calls).toEqual([]);
    expect(view.container.querySelector('[data-slot="goal-objective"]')?.textContent).toContain("Довести поддержку целей");

    // Live goal or session notices do not trigger a separate goal read; the panel renders the
    // session.get projection supplied by its parent instead (no duplicate RPC on goal events).
    await act(async () => {
      harness.emit("session.*", { topic: "session.*", at: 1 });
      harness.emit("session.goal", { topic: "session.goal", at: 2 });
      await Bun.sleep(20);
    });
    expect(reads).toBe(0);
    expect(harness.calls).toEqual([]);

    await view.update(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: { ...BASE_GOAL, objective: "Обновлённая цель" },
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    expect(reads).toBe(0);
    expect(harness.calls).toEqual([]);
    expect(view.container.querySelector('[data-slot="goal-objective"]')?.textContent).toContain("Обновлённая цель");
  });

  test("parent goal:null clears the local goal and a late goal read cannot restore it", async () => {
    const projected = createHarness();
    const view = await projected.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: BASE_GOAL,
        viewer: projected.viewer,
        sessionState: "idle",
      }),
    );
    expect(view.container.querySelector('[data-slot="goal-objective"]')?.textContent).toContain(BASE_GOAL.objective);
    await view.update(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: null,
        viewer: projected.viewer,
        sessionState: "idle",
      }),
    );
    expect(view.container.querySelector('[data-slot="goal-status"]')).toBeNull();
    expect(view.container.querySelector('[data-slot="goal-create-form"]')).not.toBeNull();
    expect(projected.calls).toEqual([]);

    let resolveLate!: (value: unknown) => void;
    const late = new Promise((resolve) => {
      resolveLate = resolve;
    });
    const pending = createHarness({
      onCall: (action) => (action === "session.goal.get" ? late : {}),
    });
    const lateView = await pending.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: pending.viewer,
        sessionState: "idle",
      }),
    );
    expect(pending.calls.some((call) => call.action === "session.goal.get")).toBe(true);
    await lateView.update(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: null,
        viewer: pending.viewer,
        sessionState: "idle",
      }),
    );
    expect(lateView.container.querySelector('[data-slot="goal-create-form"]')).not.toBeNull();
    await act(async () => {
      resolveLate({ goal: BASE_GOAL });
      await Bun.sleep(20);
    });
    expect(lateView.container.querySelector('[data-slot="goal-status"]')).toBeNull();
    expect(lateView.container.querySelector('[data-slot="goal-create-form"]')).not.toBeNull();
    expect(lateView.container.textContent ?? "").not.toContain(BASE_GOAL.objective);
  });

  test("a late goal read from the previous session cannot overwrite the new session", async () => {
    let resolveOld!: (value: unknown) => void;
    const oldRead = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const harness = createHarness({
      onCall: (action, input) => {
        if (action !== "session.goal.get") return {};
        if (input.session === "s-1") return oldRead;
        return {
          goal: {
            ...BASE_GOAL,
            sessionId: "s-2",
            objective: "Новая цель сессии",
            status: "paused",
            statusReason: { status: "paused", reason: "user_requested" },
          },
        };
      },
    });
    const view = await harness.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    expect(harness.calls.some((call) => call.action === "session.goal.get" && call.input.session === "s-1")).toBe(true);
    await view.update(
      createElement(GoalPanel, {
        sessionId: "s-2",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    expect(view.container.querySelector('[data-slot="goal-objective"]')?.textContent).toContain("Новая цель сессии");
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");
    await act(async () => {
      resolveOld({ goal: { ...BASE_GOAL, objective: "Старая цель сессии" } });
      await Bun.sleep(20);
    });
    expect(view.container.querySelector('[data-slot="goal-objective"]')?.textContent).toContain("Новая цель сессии");
    expect(view.container.textContent ?? "").not.toContain("Старая цель сессии");
  });

  test("extending an exhausted 50-turn goal adds Quick on top of usage and keeps an unlimited cap", async () => {
    const exhausted: SessionGoal = {
      ...BASE_GOAL,
      status: "budget_limited",
      statusReason: { status: "budget_limited", reason: "main_turn" },
      turnBudget: 50,
      turnsUsed: 50,
      timeBudgetSeconds: null,
      timeUsedSeconds: 1_234,
      tokenBudget: null,
    };
    const patchInputs: Array<Record<string, unknown>> = [];
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.goal.get") return { goal: exhausted };
        if (action === "session.goal.patch") {
          patchInputs.push(input);
          return {
            goal: {
              ...exhausted,
              ...input,
              status: "active",
              statusReason: null,
              sessionId: "s-1",
              updatedAt: exhausted.updatedAt + 1,
            },
          };
        }
        return {};
      },
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const quick = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="goal-preset"]')].find(
      (button) => button.getAttribute("data-preset") === "quick",
    )!;
    await act(async () => {
      quick.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    // 50/50 turns: max(50, 50) + 15 = 65; the unlimited time cap stays null, not 30m.
    expect(patchInputs).toEqual([{ session: "s-1", timeBudgetSeconds: null, turnBudget: 65 }]);
    expect(container.querySelector('[data-slot="goal-usage-turns"]')?.textContent).toContain("/ 65");
    expect(container.querySelector('[data-slot="goal-usage-time"]')?.textContent).toContain("∞");
  });

  test("token exhaustion explains that Unlimited clears the token cap", async () => {
    const tokenLimited: SessionGoal = {
      ...BASE_GOAL,
      status: "budget_limited",
      statusReason: { status: "budget_limited", reason: "token" },
      tokenBudget: 1_000,
      tokensUsed: 1_000,
    };
    const patchInputs: Array<Record<string, unknown>> = [];
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.goal.get") return { goal: tokenLimited };
        if (action === "session.goal.patch") {
          patchInputs.push(input);
          return {
            goal: {
              ...tokenLimited,
              ...input,
              status: "active",
              statusReason: null,
              sessionId: "s-1",
              updatedAt: tokenLimited.updatedAt + 1,
            },
          };
        }
        return {};
      },
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const hint = container.querySelector('[data-slot="goal-token-hint"]');
    expect(hint?.textContent).toContain("Unlimited");
    expect(hint?.textContent).toContain("токенов");
    const unlimited = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="goal-preset"]')].find(
      (button) => button.getAttribute("data-preset") === "unlimited",
    )!;
    await act(async () => {
      unlimited.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(patchInputs).toEqual([
      { session: "s-1", tokenBudget: null, turnBudget: null, timeBudgetSeconds: null },
    ]);
    expect(container.querySelector('[data-slot="goal-token-hint"]')).toBeNull();
  });

  test("a late session.get from the previous session cannot overwrite the new navigation or goal", async () => {
    let resolveOld!: (value: unknown) => void;
    const oldSession = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.read") return { records: [], page: { hasEarlier: false } };
        if (action === "session.get") {
          if (input.id === "s-1") return oldSession;
          return {
            id: "s-2",
            state: "idle",
            goal: {
              ...BASE_GOAL,
              goalId: "goal-2",
              sessionId: "s-2",
              objective: "Новая цель навигации",
            },
          };
        }
        if (action === "session.goal.get") return { goal: null };
        return {};
      },
    });
    const Detail = SessionDetailScreen.component!;
    const props = (id: string) =>
      ({ params: { id }, layout: "full", client: harness.client }) as never;
    const view = await harness.mount(createElement(Detail, props("s-1")));
    expect(harness.calls.some((call) => call.action === "session.get" && call.input.id === "s-1")).toBe(true);
    await view.update(createElement(Detail, props("s-2")));
    expect(view.container.textContent ?? "").toContain("Новая цель навигации");
    await act(async () => {
      resolveOld({
        id: "s-1",
        state: "idle",
        goal: {
          ...BASE_GOAL,
          goalId: "goal-old",
          sessionId: "s-1",
          objective: "Старая цель навигации",
        },
      });
      await Bun.sleep(30);
    });
    expect(view.container.textContent ?? "").toContain("Новая цель навигации");
    expect(view.container.textContent ?? "").not.toContain("Старая цель навигации");
  });

  test("an earlier session.get completion cannot overwrite a goal mutation", async () => {
    let resolveSession!: (value: unknown) => void;
    const oldSession = new Promise((resolve) => {
      resolveSession = resolve;
    });
    let current: SessionGoal = BASE_GOAL;
    const harness = createHarness({
      onCall: (action, input) => {
        if (action === "session.read") return { records: [], page: { hasEarlier: false } };
        if (action === "session.get") return oldSession;
        if (action === "session.goal.get") return { goal: BASE_GOAL };
        if (action === "session.goal.patch") {
          current = {
            ...current,
            status: String(input.status) as SessionGoal["status"],
            statusReason: null,
            updatedAt: current.updatedAt + 1,
          };
          return { goal: current };
        }
        return {};
      },
    });
    const Detail = SessionDetailScreen.component!;
    const view = await harness.mount(
      createElement(Detail, { params: { id: "s-1" }, layout: "full", client: harness.client } as never),
    );
    const toggle = view.container.querySelector<HTMLButtonElement>('[data-slot="session-goal-toggle"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    const pause = view.container.querySelector<HTMLButtonElement>('[data-slot="goal-pause"]');
    expect(pause).not.toBeNull();
    await act(async () => {
      pause!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");

    await act(async () => {
      resolveSession({ id: "s-1", state: "idle", goal: BASE_GOAL });
      await Bun.sleep(30);
    });
    // The earlier session.get carries the old active goal, but the mutation epoch protects it.
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");
    expect(harness.calls.some((call) => call.action === "session.goal.patch")).toBe(true);
  });

  test("an earlier session.get completion cannot overwrite a goal clear", async () => {
    let resolveSession!: (value: unknown) => void;
    const oldSession = new Promise((resolve) => {
      resolveSession = resolve;
    });
    const harness = createHarness({
      onCall: (action) => {
        if (action === "session.read") return { records: [], page: { hasEarlier: false } };
        if (action === "session.get") return oldSession;
        if (action === "session.goal.get") return { goal: BASE_GOAL };
        if (action === "session.goal.clear") return { cleared: true };
        return {};
      },
    });
    const Detail = SessionDetailScreen.component!;
    const view = await harness.mount(
      createElement(Detail, { params: { id: "s-1" }, layout: "full", client: harness.client } as never),
    );
    const toggle = view.container.querySelector<HTMLButtonElement>('[data-slot="session-goal-toggle"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    const clear = view.container.querySelector<HTMLButtonElement>('[data-slot="goal-clear"]');
    expect(clear).not.toBeNull();
    await act(async () => {
      clear!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')).toBeNull();
    expect(view.container.querySelector('[data-slot="goal-create-form"]')).not.toBeNull();

    await act(async () => {
      // The pending session.get still carries the cleared goal; the mutation epoch must win.
      resolveSession({ id: "s-1", state: "idle", goal: BASE_GOAL });
      await Bun.sleep(30);
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')).toBeNull();
    expect(view.container.querySelector('[data-slot="goal-create-form"]')).not.toBeNull();
    expect(view.container.textContent ?? "").not.toContain(BASE_GOAL.objective);
    expect(harness.calls.some((call) => call.action === "session.goal.clear")).toBe(true);
  });

  test("a pause reply newer than the shown snapshot applies after a pre-mutation parent snapshot", async () => {
    let resolvePatch!: (value: unknown) => void;
    const patch = new Promise((resolve) => {
      resolvePatch = resolve;
    });
    const harness = createHarness({
      onCall: (action) => (action === "session.goal.patch" ? patch : {}),
    });
    const changes: Array<{ status: string | null; source: string | undefined }> = [];
    const view = await harness.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: BASE_GOAL,
        viewer: harness.viewer,
        sessionState: "idle",
        onChange: (nextGoal, source) => changes.push({ status: nextGoal?.status ?? null, source }),
      }),
    );
    const pause = view.container.querySelector<HTMLButtonElement>('[data-slot="goal-pause"]')!;
    await act(async () => {
      pause.click();
    });
    await act(async () => {
      // A parent re-render carrying a pre-pause snapshot (new object, same updatedAt) must not
      // cause the newer pause reply to be dropped.
      await view.update(
        createElement(GoalPanel, {
          sessionId: "s-1",
          goal: { ...BASE_GOAL },
          viewer: harness.viewer,
          sessionState: "idle",
          onChange: (nextGoal, source) => changes.push({ status: nextGoal?.status ?? null, source }),
        }),
      );
    });
    await act(async () => {
      resolvePatch({
        goal: {
          ...BASE_GOAL,
          status: "paused",
          statusReason: null,
          updatedAt: BASE_GOAL.updatedAt + 1,
        },
      });
      await Bun.sleep(20);
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");
    expect(view.container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Цель на паузе");
    expect(changes).toEqual([{ status: "paused", source: "mutation" }]);
  });

  test("a late parent snapshot cannot roll back a completed goal mutation", async () => {
    let resolvePatch!: (value: unknown) => void;
    const patch = new Promise((resolve) => {
      resolvePatch = resolve;
    });
    const harness = createHarness({
      onCall: (action) => (action === "session.goal.patch" ? patch : {}),
    });
    const view = await harness.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: BASE_GOAL,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const pause = view.container.querySelector<HTMLButtonElement>('[data-slot="goal-pause"]')!;
    await act(async () => {
      pause.click();
    });
    await act(async () => {
      resolvePatch({
        goal: {
          ...BASE_GOAL,
          status: "paused",
          statusReason: null,
          updatedAt: BASE_GOAL.updatedAt + 1,
        },
      });
      await Bun.sleep(20);
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");

    await act(async () => {
      // An older session.get projection arrives late with the pre-pause goal.
      await view.update(
        createElement(GoalPanel, {
          sessionId: "s-1",
          goal: { ...BASE_GOAL },
          viewer: harness.viewer,
          sessionState: "idle",
        }),
      );
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Пауза");
    expect(view.container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Цель на паузе");
  });

  test("an older mutation reply is ignored, keeps its receipt and reloads", async () => {
    let resolvePatch!: (value: unknown) => void;
    const patch = new Promise((resolve) => {
      resolvePatch = resolve;
    });
    const newer: SessionGoal = {
      ...BASE_GOAL,
      status: "blocked",
      statusReason: null,
      updatedAt: BASE_GOAL.updatedAt + 10,
    };
    let goalGets = 0;
    const harness = createHarness({
      onCall: (action) => {
        if (action === "session.goal.patch") return patch;
        if (action === "session.goal.get") {
          goalGets += 1;
          return { goal: newer };
        }
        return {};
      },
    });
    const view = await harness.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: BASE_GOAL,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const pause = view.container.querySelector<HTMLButtonElement>('[data-slot="goal-pause"]')!;
    await act(async () => {
      pause.click();
    });
    await act(async () => {
      await view.update(
        createElement(GoalPanel, {
          sessionId: "s-1",
          goal: newer,
          viewer: harness.viewer,
          sessionState: "idle",
        }),
      );
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Заблокирована");
    await act(async () => {
      resolvePatch({
        goal: {
          ...BASE_GOAL,
          status: "paused",
          statusReason: null,
          updatedAt: BASE_GOAL.updatedAt + 1,
        },
      });
      await Bun.sleep(30);
    });
    expect(view.container.querySelector('[data-slot="goal-status"]')?.textContent).toBe("Заблокирована");
    expect(view.container.querySelector('[data-slot="goal-receipt"]')?.textContent).toBe("Цель на паузе");
    expect(goalGets).toBe(1);
  });

  test("a failed mutation keeps its error after an older snapshot moves the panel", async () => {
    let rejectPatch!: (reason: unknown) => void;
    const patch = new Promise((_, reject) => {
      rejectPatch = reject;
    });
    const harness = createHarness({
      onCall: (action) => (action === "session.goal.patch" ? patch : {}),
    });
    const view = await harness.mount(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: BASE_GOAL,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const pause = view.container.querySelector<HTMLButtonElement>('[data-slot="goal-pause"]')!;
    await act(async () => {
      pause.click();
    });
    await act(async () => {
      await view.update(
        createElement(GoalPanel, {
          sessionId: "s-1",
          goal: { ...BASE_GOAL },
          viewer: harness.viewer,
          sessionState: "idle",
        }),
      );
    });
    await act(async () => {
      rejectPatch(new Error("Не удалось поставить цель на паузу"));
      await Bun.sleep(20);
    });
    expect(view.container.querySelector('[data-slot="goal-error"]')?.textContent).toContain(
      "Не удалось поставить цель на паузу",
    );
    expect(view.container.querySelector('[data-slot="goal-receipt"]')).toBeNull();
  });

  test("an invalid verification timeout in the create form is rejected before create", async () => {
    const harness = createHarness({
      onCall: (action) => (action === "session.goal.get" ? { goal: null } : {}),
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const form = container.querySelector<HTMLFormElement>('[data-slot="goal-create-form"]')!;
    expect(form).not.toBeNull();
    await act(async () => {
      setFieldValue(form.querySelector<HTMLTextAreaElement>('textarea[name="objective"]')!, "Цель с плохим таймаутом");
      setFieldValue(form.querySelector<HTMLInputElement>('input[name="verifyTimeoutSeconds"]')!, "0");
    });
    await act(async () => {
      form.querySelector<HTMLButtonElement>('[data-slot="goal-create"]')!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(harness.calls.some((call) => call.action === "session.goal.create")).toBe(false);
    expect(container.querySelector('[data-slot="goal-error"]')?.textContent).toContain("Таймаут проверки");
    expect(container.querySelector('[data-slot="session-goal-panel"]')).not.toBeNull();
  });

  test("never hides a truncated excerpt without its size and read-full pointer", async () => {
    const goal: SessionGoal = {
      ...BASE_GOAL,
      lastVerification: {
        ...BASE_GOAL.lastVerification!,
        commandCheck: {
          command: "bun test",
          exitCode: 1,
          timedOut: false,
          durationMs: 10,
          passed: false,
          outputExcerpt: "first lines only",
          fullOutputRef: "artifact:kept/verbatim?x=1&y=2",
          totalChars: 123_456,
          readFull: "niwa records read artifact:kept/verbatim?x=1&y=2",
        },
      },
    };
    const harness = createHarness({
      onCall: (action) => (action === "session.goal.get" ? { goal } : {}),
    });
    const container = await harness.render(
      createElement(GoalPanel, {
        sessionId: "s-1",
        goal: undefined,
        viewer: harness.viewer,
        sessionState: "idle",
      }),
    );
    const note = container.querySelector('[data-slot="goal-command-truncation"]')?.textContent ?? "";
    expect(note).toContain("123456");
    expect(note).toContain("artifact:kept/verbatim?x=1&y=2");
    expect(container.querySelector('[data-slot="goal-full-output-ref"]')?.textContent).toContain(
      "artifact:kept/verbatim?x=1&y=2",
    );
    expect(container.querySelector('[data-slot="goal-read-full"]')?.textContent).toContain(
      "niwa records read artifact:kept/verbatim?x=1&y=2",
    );
    expect(container.querySelector('[data-slot="goal-command-output"]')?.textContent).toBe("first lines only");
  });
});
