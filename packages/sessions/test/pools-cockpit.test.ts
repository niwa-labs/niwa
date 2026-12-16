/**
 * Browser UI tests for `@niwa-labs/sessions` trusted screens on `@niwa-labs/ui` + `@niwa-labs/ui-kit`:
 * - `PoolsScreen` (`sessions.pools`): summary totals, nested lanes, protections, tabs, filters,
 *   aggregate-only viewer ACL, CAS probe/release/resolve dialogs, conflict refetch, stale stream lock.
 * - `NewSessionScreen` (`sessions.new`): pre-start `session.pool.resolve` readiness check,
 *   collapsed advanced options, stable idempotent `operationId`, navigation to created session.
 */

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";

import {
  NiwaProvider,
  formatTarget,
  parseTarget,
  target,
  type ChangeNotice,
  type NavigationController,
  type NiwaClient,
  type Target,
  type ViewerSummary,
} from "@niwa-labs/ui";

import type { OperationRow, PoolListItem, PoolSummary } from "../src/contracts.ts";
import sessionsUiBundle, {
  NewSessionScreen,
  PoolsScreen,
  formatPoolStatusSummary,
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

type CallHandler = (action: string, input: unknown, opts?: { operationId?: string }) => Promise<unknown> | unknown;

const OWNER_POOL_ACTIONS = [
  "session.list",
  "session.overview",
  "session.start",
  "session.pool.summary",
  "session.pool.list",
  "session.pool.resolve",
  "session.pool.operations",
  "session.pool.probe",
  "session.pool.release",
  "session.operation.get",
  "session.operation.resolve",
] as const;

function createMockUiHarness(opts: {
  viewerActions?: readonly string[];
  owner?: boolean;
  onCall: CallHandler;
}) {
  const calls: Array<{ action: string; input: unknown; operationId?: string }> = [];
  const topicListeners = new Map<string, Set<(notice: ChangeNotice) => void>>();
  const visited: string[] = [];

  const viewerSummary: ViewerSummary = {
    principal: { kind: opts.owner === false ? "client" : "owner", id: opts.owner === false ? "viewer-1" : "web" },
    audience: opts.owner === false ? "delegate" : "owner",
    isOwner: opts.owner ?? true,
    capabilities: opts.viewerActions ? [...opts.viewerActions] : [...OWNER_POOL_ACTIONS],
    allowedActions: opts.viewerActions ? [...opts.viewerActions] : [...OWNER_POOL_ACTIONS],
  };

  const client: NiwaClient = {
    viewer: async () => viewerSummary,
    call: async <O = unknown, I = Record<string, unknown>>(
      action: string,
      input?: I,
      callOpts?: { operationId?: string },
    ): Promise<O> => {
      calls.push({
        action,
        input,
        ...(callOpts?.operationId === undefined ? {} : { operationId: callOpts.operationId }),
      });
      return (await opts.onCall(action, input, callOpts)) as O;
    },
    read: async () => ({ items: [] }),
    on: (topic, listener) => {
      let set = topicListeners.get(topic);
      if (set === undefined) {
        set = new Set();
        topicListeners.set(topic, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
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
        const canonical = typeof to === "string" ? formatTarget(parseTarget(to)) : formatTarget(to);
        visited.push(canonical);
      },
      discuss: async () => {},
    },
    report: async () => {},
  };

  const navigation: NavigationController = {
    current: null,
    navigate: (to) => {
      const canonical = typeof to === "string" ? formatTarget(parseTarget(to)) : formatTarget(to);
      visited.push(canonical);
    },
    back: () => {},
  };

  async function render(node: ReactNode): Promise<HTMLElement> {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRootFn(container);
    mounted.push({ root, container });
    await act(async () => {
      root.render(createElement(NiwaProvider, { client, navigation }, node));
    });
    await act(async () => {
      await Bun.sleep(25);
    });
    return container;
  }

  async function flush(ms = 25): Promise<void> {
    await act(async () => {
      await Bun.sleep(ms);
    });
  }

  function emitLive(notice: ChangeNotice): void {
    for (const listeners of topicListeners.values()) {
      for (const listener of listeners) {
        listener(notice);
      }
    }
  }

  return { client, calls, visited, render, flush, emitLive };
}

const BASE_AS_OF = 1_800_000_000_000;

const SAMPLE_SUMMARY: PoolSummary = {
  asOf: BASE_AS_OF,
  rev: 4,
  activeFinite: 5,
  capFinite: 12,
  activeUnbounded: 1,
  coolingAccounts: 2,
  retrying: 3,
  uncertain: 1,
  queued: 4,
};

const SAMPLE_POOLS: PoolListItem[] = [
  {
    id: "provider-alpha",
    scope: "pool:provider-alpha",
    generation: 7,
    cap: 7,
    active: 3,
    queued: 3,
    eligible: 1,
    blocked: 2,
    gate: "gated",
    untilMs: BASE_AS_OF + 120_000,
    source: "rate_limit_info",
    observation: {
      kind: "quota",
      source: "rate_limit_info",
      confidence: "verified",
      observedAt: BASE_AS_OF - 15_000,
      resetAtMs: BASE_AS_OF + 119_000,
      remaining: 0,
      unit: "requests",
      marginMs: 1000,
    },
    lanes: [
      {
        id: "tier-heavy",
        scope: "lane:provider-alpha:tier-heavy",
        generation: 3,
        cap: 2,
        active: 1,
        queued: 2,
        eligible: 0,
        blocked: 2,
        gate: "gated",
        untilMs: BASE_AS_OF + 120_000,
      },
    ],
    protections: [
      {
        scope: "smooth:provider-alpha:overload:family-a",
        kind: "overload",
        family: "family-a",
        generation: 2,
        gate: "gated",
        untilMs: BASE_AS_OF + 15_000,
        affectedSessions: 3,
      },
    ],
  },
  {
    id: "provider-beta",
    scope: "pool:provider-beta",
    generation: 4,
    cap: 5,
    active: 2,
    queued: 1,
    eligible: 1,
    blocked: 0,
    gate: "held",
    lanes: [],
  },
];

const SAMPLE_OPERATIONS: Record<string, OperationRow[]> = {
  queue: [
    {
      operation: "op-queue-1",
      revision: 2,
      originKind: "workflow",
      originLabel: "run-build",
      session: "s-aa11bb",
      run: "run-123456",
      pool: "provider-alpha",
      lane: "tier-heavy",
      state: "queued",
      ticket: 14,
      blockedBy: "lane:provider-alpha:tier-heavy",
      attempt: 1,
      since: BASE_AS_OF - 30_000,
      canResolve: false,
    },
  ],
  retrying: [
    {
      operation: "op-retry-1",
      revision: 3,
      originKind: "agent",
      originLabel: "worker-a",
      session: "s-cc22dd",
      pool: "provider-alpha",
      state: "retry_due",
      attempt: 2,
      retryOrdinal: 1,
      failureKind: "overloaded",
      safeCode: "http_529",
      delivery: "rejected",
      localDue: BASE_AS_OF + 12_000,
      effectiveDue: BASE_AS_OF + 20_000,
      since: BASE_AS_OF - 45_000,
      canResolve: false,
    },
  ],
  active: [
    {
      operation: "op-active-1",
      revision: 5,
      originKind: "owner",
      session: "s-ee33ff",
      pool: "provider-beta",
      state: "running",
      attempt: 1,
      since: BASE_AS_OF - 10_000,
      canResolve: false,
    },
  ],
  resolve: [
    {
      operation: "op-uncertain-1",
      revision: 9,
      originKind: "workflow",
      run: "run-999999",
      session: "s-ff44aa",
      pool: "provider-alpha",
      state: "uncertain",
      attempt: 1,
      failureKind: "transient",
      safeCode: "disconnect_after_upload",
      delivery: "unknown",
      since: BASE_AS_OF - 60_000,
      canResolve: true,
    },
  ],
};

function setInputValue(input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string): void {
  const view = input.ownerDocument.defaultView;
  const EventCtor = view?.Event ?? Event;
  const proto =
    input.tagName === "TEXTAREA"
      ? (view?.HTMLTextAreaElement?.prototype ?? Object.getPrototypeOf(input))
      : input.tagName === "SELECT"
        ? (view?.HTMLSelectElement?.prototype ?? Object.getPrototypeOf(input))
        : (view?.HTMLInputElement?.prototype ?? Object.getPrototypeOf(input));
  const setter =
    Object.getOwnPropertyDescriptor(proto, "value")?.set ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new EventCtor("input", { bubbles: true }));
  input.dispatchEvent(new EventCtor("change", { bubbles: true }));
}

describe("sessions trusted UI screens", () => {
  test("UiModuleBundle exports all 5 screens cleanly", () => {
    expect(sessionsUiBundle.id).toBe("sessions");
    expect(Object.keys(sessionsUiBundle.screens).sort()).toEqual([
      "sessions.list",
      "sessions.new",
      "sessions.operations",
      "sessions.pools",
      "sessions.session",
    ]);
  });

  test("formatPoolStatusSummary formats exact copy, hides zero warnings, and separates unbounded counts", () => {
    const full = formatPoolStatusSummary({
      asOf: BASE_AS_OF,
      rev: 1,
      activeFinite: 5,
      capFinite: 12,
      activeUnbounded: 0,
      coolingAccounts: 2,
      retrying: 3,
      uncertain: 0,
    });
    expect(full.label).toBe("Слоты 5/12 · Ожидают сброса 2 · Повторы 3");

    const quiet = formatPoolStatusSummary({
      asOf: BASE_AS_OF,
      rev: 1,
      activeFinite: 4,
      capFinite: 10,
      activeUnbounded: 0,
      coolingAccounts: 0,
      retrying: 0,
      uncertain: 0,
    });
    expect(quiet.label).toBe("Слоты 4/10");
    expect(quiet.label).not.toContain("Ожидают сброса");
    expect(quiet.label).not.toContain("Повторы");

    const unboundedOnly = formatPoolStatusSummary({
      asOf: BASE_AS_OF,
      rev: 1,
      activeFinite: 0,
      capFinite: 0,
      activeUnbounded: 3,
      coolingAccounts: 0,
      retrying: 1,
      uncertain: 0,
    });
    expect(unboundedOnly.label).toBe("Активно 3 (без лимита) · Повторы 1");
  });

  test("PoolsScreen displays pools, nested lanes, separate overload protections, tabs, and shared filters", async () => {
    const h = createMockUiHarness({
      onCall: (action, input) => {
        if (action === "session.pool.summary") return SAMPLE_SUMMARY;
        if (action === "session.pool.list") {
          return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_POOLS };
        }
        if (action === "session.pool.operations") {
          const tab = (input as { tab?: string }).tab ?? "queue";
          return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_OPERATIONS[tab] ?? [] };
        }
        return {};
      },
    });

    const container = await h.render(
      createElement(PoolsScreen.component, { params: {}, layout: "full", client: h.client }),
    );

    expect(container.querySelector('[data-slot="summary-slots"]')?.textContent).toBe("5/12");
    expect(container.querySelector('[data-slot="summary-unbounded"]')?.textContent).toContain("Без лимита: 1");
    expect(container.querySelector('[data-slot="summary-cooling"]')?.textContent).toBe("2");
    expect(container.querySelector('[data-slot="summary-retrying"]')?.textContent).toBe("3");
    expect(container.querySelector('[data-slot="summary-uncertain"]')?.textContent).toBe("1");

    expect(container.textContent).toContain("provider-alpha");
    expect(container.textContent).toContain("Сброс подписки");
    expect(container.textContent).toContain("tier-heavy");
    expect(container.textContent).toContain("Защита от перегрузки (отдельно от сброса подписки)");
    expect(container.textContent).toContain("Сглаживание перегрузки");
    expect(container.textContent).toContain("FIFO #14");
    expect(container.textContent).toContain("op-queue-1");

    const retryingTab = container.querySelector<HTMLButtonElement>('[data-tab="retrying"]')!;
    await act(async () => {
      retryingTab.click();
    });
    await h.flush();
    expect(container.textContent).toContain("op-retry-1");
    expect(container.textContent).toContain("Без позиции FIFO до готовности");

    const poolSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Фильтр по подписке"]')!;
    const originSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Фильтр по источнику"]')!;
    const stateSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Фильтр по состоянию"]')!;
    await act(async () => {
      setInputValue(poolSelect, "provider-alpha");
      setInputValue(originSelect, "agent");
      setInputValue(stateSelect, "retry_due");
    });
    await h.flush();

    const filteredCall = h.calls.findLast((c) => c.action === "session.pool.operations");
    expect(filteredCall?.input).toMatchObject({
      tab: "retrying",
      pool: "provider-alpha",
      origin: "agent",
      state: "retry_due",
    });

    const activeTab = container.querySelector<HTMLButtonElement>('[data-tab="active"]')!;
    await act(async () => {
      activeTab.click();
    });
    await h.flush();
    expect(container.textContent).toContain("op-active-1");

    const resolveTab = container.querySelector<HTMLButtonElement>('[data-tab="resolve"]')!;
    await act(async () => {
      resolveTab.click();
    });
    await h.flush();
    expect(container.textContent).toContain("op-uncertain-1");
  });

  test("aggregate-only viewer sees totals and pools without querying or leaking operation identities", async () => {
    const h = createMockUiHarness({
      owner: false,
      viewerActions: ["session.pool.summary", "session.pool.list"],
      onCall: (action) => {
        if (action === "session.pool.summary") return SAMPLE_SUMMARY;
        if (action === "session.pool.list") return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_POOLS };
        throw new Error(`unexpected action ${action}`);
      },
    });

    const container = await h.render(
      createElement(PoolsScreen.component, { params: {}, layout: "full", client: h.client }),
    );

    expect(container.querySelector('[data-slot="summary-slots"]')?.textContent).toBe("5/12");
    expect(container.textContent).toContain("provider-alpha");
    expect(container.querySelector('[data-slot="operations-restricted"]')).not.toBeNull();
    expect(h.calls.some((c) => c.action === "session.pool.operations")).toBe(false);
    expect(container.textContent).not.toContain("op-queue-1");
  });

  test("stale generation conflict on probe shows conflict alert and triggers immediate refetch", async () => {
    let listCalls = 0;
    let summaryCalls = 0;
    const h = createMockUiHarness({
      onCall: (action) => {
        if (action === "session.pool.summary") {
          summaryCalls += 1;
          return SAMPLE_SUMMARY;
        }
        if (action === "session.pool.list") {
          listCalls += 1;
          return { asOf: BASE_AS_OF, rev: 4 + listCalls, items: SAMPLE_POOLS };
        }
        if (action === "session.pool.operations") {
          return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_OPERATIONS.queue };
        }
        if (action === "session.pool.probe") {
          throw Object.assign(new Error("stale generation expected 7 got 8"), { code: "conflict", status: 409 });
        }
        return {};
      },
    });

    const container = await h.render(
      createElement(PoolsScreen.component, { params: {}, layout: "full", client: h.client }),
    );
    const beforeListCalls = listCalls;
    const beforeSummaryCalls = summaryCalls;

    const probeBtn = container.querySelector<HTMLButtonElement>('[data-pool="provider-alpha"] button[data-slot="button"]')!;
    expect(probeBtn.textContent).toContain("Проверить слот");
    await act(async () => {
      probeBtn.click();
    });

    const dialog = container.querySelector('[data-slot="pool-control-dialog"]')!;
    const reasonInput = dialog.querySelector<HTMLInputElement>('input[name="reason"]')!;
    await act(async () => {
      setInputValue(reasonInput, "verify reset elapsed");
    });

    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await h.flush();

    const probeCall = h.calls.find((c) => c.action === "session.pool.probe");
    expect(probeCall?.input).toMatchObject({
      scope: "pool:provider-alpha",
      expectedGeneration: 7,
      reason: "verify reset elapsed",
    });
    expect(typeof (probeCall?.input as { key?: unknown }).key).toBe("string");

    expect(container.querySelector('[data-slot="control-conflict"]')?.textContent).toContain("Состояние изменилось");
    expect(listCalls).toBeGreaterThan(beforeListCalls);
    expect(summaryCalls).toBeGreaterThan(beforeSummaryCalls);
  });

  test("release and resolve controls pass CAS generation/revision + key + reason + evidenceRef, and revoked live notice locks controls", async () => {
    const h = createMockUiHarness({
      onCall: (action, input) => {
        if (action === "session.pool.summary") return SAMPLE_SUMMARY;
        if (action === "session.pool.list") return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_POOLS };
        if (action === "session.pool.operations") {
          const tab = (input as { tab?: string }).tab ?? "queue";
          return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_OPERATIONS[tab] ?? [] };
        }
        if (action === "session.pool.release") {
          return { state: "half-open", generation: 5 };
        }
        if (action === "session.operation.resolve") {
          return { state: "cancelled", revision: 10 };
        }
        return {};
      },
    });

    const container = await h.render(
      createElement(PoolsScreen.component, { params: {}, layout: "full", client: h.client }),
    );

    const betaButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-pool="provider-beta"] button')];
    const releaseBtn = betaButtons.find((b) => b.textContent?.includes("Снять удержание"))!;
    await act(async () => {
      releaseBtn.click();
    });

    let dialog = container.querySelector('[data-slot="pool-control-dialog"]')!;
    await act(async () => {
      setInputValue(dialog.querySelector<HTMLInputElement>('input[name="evidenceRef"]')!, "audit:billing-ok");
      setInputValue(dialog.querySelector<HTMLInputElement>('input[name="reason"]')!, "billing verified");
    });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await h.flush();

    expect(h.calls.find((c) => c.action === "session.pool.release")?.input).toMatchObject({
      scope: "pool:provider-beta",
      expectedGeneration: 4,
      evidenceRef: "audit:billing-ok",
      reason: "billing verified",
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tab="resolve"]')!.click();
    });
    await h.flush();

    const resolveBtn = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="operation-row"] button')].find((b) =>
      b.textContent?.includes("Решить"),
    )!;
    await act(async () => {
      resolveBtn.click();
    });
    dialog = container.querySelector('[data-slot="pool-control-dialog"]')!;
    const abandonRadio = dialog.querySelector<HTMLInputElement>('input[value="abandon"]')!;
    await act(async () => {
      abandonRadio.click();
      setInputValue(dialog.querySelector<HTMLInputElement>('input[name="evidenceRef"]')!, "audit:stop-proof");
      setInputValue(dialog.querySelector<HTMLInputElement>('input[name="reason"]')!, "confirmed stopped");
    });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await h.flush();

    expect(h.calls.find((c) => c.action === "session.operation.resolve")?.input).toMatchObject({
      operation: "op-uncertain-1",
      expectedRev: 9,
      decision: "abandon",
      evidenceRef: "audit:stop-proof",
      reason: "confirmed stopped",
    });

    // Revoked / disconnected notice dims page & disables controls.
    await act(async () => {
      h.emitLive({ topic: "session.*", revoked: true, at: BASE_AS_OF + 5000 });
    });
    expect(container.querySelector('[data-slot="pools-page"]')?.getAttribute("data-stale")).toBe("true");
    expect(container.querySelector('[data-slot="pools-stale-banner"]')).not.toBeNull();
    const disabledControls = [...container.querySelectorAll<HTMLButtonElement>('[data-pool="provider-beta"] button')].filter((b) =>
      b.textContent?.includes("Снять удержание"),
    );
    expect(disabledControls[0]?.disabled).toBe(true);
  });

  test("NewSessionScreen checks pool readiness via session.pool.resolve, passes idempotent operationId, and navigates to created session", async () => {
    const h = createMockUiHarness({
      onCall: (action, input) => {
        if (action === "session.overview") {
          return {
            harnesses: [
              {
                name: "codex-main",
                kind: "codex",
                primary: true,
                model: "gpt-5.4",
                control: { start: true },
                models: [{ id: "gpt-5.4", name: "GPT 5.4" }],
              },
            ],
          };
        }
        if (action === "session.pool.resolve") {
          return {
            pool: "openai-main",
            lane: "fast",
            available: true,
          };
        }
        if (action === "session.start") {
          return {
            session: "s-created-99",
            ref: "codex-main native-99",
            operation: (input as { operation?: string }).operation,
          };
        }
        return {};
      },
    });

    const container = await h.render(
      createElement(NewSessionScreen.component, {
        params: { cwd: "/tmp/demo-worktree" },
        layout: "full",
        client: h.client,
      }),
    );

    // Pre-start pool readiness check ran automatically.
    expect(h.calls.some((c) => c.action === "session.pool.resolve")).toBe(true);
    expect(container.querySelector('[data-slot="pool-readiness"]')?.textContent).toContain("openai-main");
    expect(container.querySelector('[data-slot="pool-readiness"]')?.textContent).toContain("Доступен");

    const promptField = container.querySelector<HTMLTextAreaElement>('textarea[name="prompt"]')!;
    await act(async () => {
      setInputValue(promptField, "Inspect failing tests");
    });
    await h.flush();
    expect(promptField.value).toBe("Inspect failing tests");

    const form = container.querySelector("form")!;
    const SubmitEventCtor = form.ownerDocument.defaultView?.Event ?? Event;
    await act(async () => {
      form.dispatchEvent(new SubmitEventCtor("submit", { bubbles: true, cancelable: true }));
    });
    await h.flush();

    const startCall = h.calls.find((c) => c.action === "session.start");
    expect(startCall).toBeDefined();
    expect(startCall?.input).toMatchObject({
      harness: "codex-main",
      model: "gpt-5.4",
      cwd: "/tmp/demo-worktree",
      prompt: "Inspect failing tests",
    });
    expect(typeof startCall?.operationId).toBe("string");
    expect((startCall?.input as { operation?: string }).operation).toBe(startCall?.operationId);
    expect(h.visited).toContain(formatTarget(target.entity("session", "s-created-99")));
  });
});
