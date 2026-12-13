/**
 * Cockpit UI tests for host-wide subscription pools, retries, status bar, and guarded controls.
 */

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";

import {
  CockpitProvider,
  HostCallError,
  PageView,
  Slot,
  createRecordStream,
  createViewer,
  loadPlugins,
  type CockpitRuntime,
  type HostClient,
  type PluginFault,
  type StoredRecord,
  type StreamStatus,
} from "@niwa-labs/cockpit-sdk";

import sessionsCockpit from "../src/cockpit/index.tsx";
import { formatPoolStatusSummary } from "../src/cockpit/pool-status.tsx";
import type { OperationRow, PoolListItem, PoolSummary } from "../src/contracts.ts";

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

const mounted: Array<{ root: Root; container: HTMLElement; queryClient: QueryClient }> = [];

afterEach(async () => {
  for (const item of mounted.splice(0)) {
    await act(async () => {
      item.root.unmount();
    });
    item.queryClient.clear();
    item.container.remove();
  }
});

type CallHandler = (action: string, input: unknown) => Promise<unknown> | unknown;

const OWNER_POOL_ACTIONS = [
  "session.list",
  "session.pool.summary",
  "session.pool.list",
  "session.pool.operations",
  "session.pool.probe",
  "session.pool.release",
  "session.operation.resolve",
] as const;

async function createTestHarness(opts: {
  viewerActions?: readonly string[];
  owner?: boolean;
  onCall: CallHandler;
}) {
  const calls: Array<{ action: string; input: unknown }> = [];
  const host: HostClient = {
    info: async () => ({ actions: [], seq: 10 }),
    call: async (action, input) => {
      const name = typeof action === "string" ? action : action.name;
      calls.push({ action: name, input });
      return await opts.onCall(name, input);
    },
    records: {
      read: async () => ({ records: [], next: 0 }),
      since: async function* () {
        // idle test feed
      },
    },
  };

  const viewer = createViewer({
    id: opts.owner === false ? "viewer-1" : "web",
    owner: opts.owner ?? true,
    actions: opts.viewerActions ? [...opts.viewerActions] : [...OWNER_POOL_ACTIONS],
  });
  const records = createRecordStream(host);
  const { registry, faults: loadFaults } = await loadPlugins(
    [{ id: "sessions", load: async () => ({ default: sessionsCockpit }) }],
    { viewer, host, records },
  );
  const faults: PluginFault[] = [...loadFaults];
  const visited: string[] = [];
  const runtime: CockpitRuntime = {
    viewer,
    host,
    records,
    registry,
    navigator: { navigate: (to) => void visited.push(to) },
    reportFault: (f) => void faults.push(f),
  };

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });

  async function render(node: ReactNode): Promise<HTMLElement> {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRootFn(container);
    mounted.push({ root, container, queryClient });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CockpitProvider, { runtime }, node),
        ),
      );
    });
    // Flush initial query microtasks
    await act(async () => {
      await Bun.sleep(20);
    });
    return container;
  }

  async function flush(ms = 25): Promise<void> {
    await act(async () => {
      await Bun.sleep(ms);
    });
  }

  function setStreamStatus(status: StreamStatus): void {
    records.store.setState({ status });
  }

  function emitRecord(record: StoredRecord): void {
    records.ingest([record]);
  }

  return { runtime, registry, calls, visited, faults, render, flush, setStreamStatus, emitRecord };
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

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = Object.getPrototypeOf(input);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("sessions cockpit pools UI", () => {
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

  test("mounts /pools page, shell.status, and home.tile only when viewer has session.pool.summary", async () => {
    const allowed = await createTestHarness({
      owner: false,
      viewerActions: ["session.pool.summary", "session.list"],
      onCall: () => SAMPLE_SUMMARY,
    });
    expect(allowed.faults).toEqual([]);
    const page = allowed.registry.pages.find((p) => p.path === "/pools");
    expect(page).toBeDefined();
    expect(page?.title).toBe("Подписки и повторы");
    expect(page?.nav).toEqual({ group: "execution", order: 21 });
    expect(allowed.registry.slot("shell.status").map((c) => `${c.plugin}:${c.key}`)).toEqual(["sessions:pools"]);
    expect(allowed.registry.slot("home.tile").map((c) => `${c.plugin}:${c.key}`)).toEqual([
      "sessions:sessions",
      "sessions:pools",
    ]);

    const denied = await createTestHarness({
      owner: false,
      viewerActions: ["session.list"],
      onCall: () => ({}),
    });
    expect(denied.registry.pages.find((p) => p.path === "/pools")).toBeUndefined();
    expect(denied.registry.slot("shell.status")).toEqual([]);
    expect(denied.registry.slot("home.tile").map((c) => c.key)).toEqual(["sessions"]);
  });

  test("PoolStatus renders compact footer link, updates on SSE record, and navigates to /pools", async () => {
    let summary: PoolSummary = {
      asOf: BASE_AS_OF,
      rev: 1,
      activeFinite: 5,
      capFinite: 12,
      activeUnbounded: 0,
      coolingAccounts: 2,
      retrying: 3,
      uncertain: 0,
    };

    const h = await createTestHarness({
      onCall: (action) => {
        if (action === "session.pool.summary") return summary;
        return {};
      },
    });

    const container = await h.render(createElement(Slot, { name: "shell.status" }));
    const link = container.querySelector<HTMLAnchorElement>('[data-slot="pool-status"] a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("/pools");
    expect(link?.textContent).toContain("Слоты 5/12 · Ожидают сброса 2 · Повторы 3");

    await act(async () => {
      link!.click();
    });
    expect(h.visited).toEqual(["/pools"]);

    // Live SSE pool change invalidates and updates summary counts cleanly.
    summary = { ...summary, rev: 2, activeFinite: 2, coolingAccounts: 0, retrying: 0 };
    await act(async () => {
      h.emitRecord({
        id: "rec-1",
        seq: 11,
        type: "session.pool.changed",
        schema: 1,
        at: BASE_AS_OF + 1000,
        stream: "main",
        cause: null,
        root: "rec-1",
        data: { pool: "provider-alpha" },
      });
    });
    await h.flush();
    expect(link?.textContent).toContain("Слоты 2/12");
    expect(link?.textContent).not.toContain("Ожидают сброса");
    expect(link?.textContent).not.toContain("Повторы");
  });

  test("PoolsPage displays pools, nested lanes, separate overload protections, tabs, and shared filters", async () => {
    const h = await createTestHarness({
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

    const page = h.registry.pages.find((p) => p.path === "/pools")!;
    const container = await h.render(createElement(PageView, { page, params: {}, search: {} }));

    expect(container.querySelector('[data-slot="summary-slots"]')?.textContent).toBe("5/12");
    expect(container.querySelector('[data-slot="summary-unbounded"]')?.textContent).toContain("Без лимита: 1");
    expect(container.querySelector('[data-slot="summary-cooling"]')?.textContent).toBe("2");
    expect(container.querySelector('[data-slot="summary-retrying"]')?.textContent).toBe("3");
    expect(container.querySelector('[data-slot="summary-uncertain"]')?.textContent).toBe("1");

    // Pool, nested lane, observation, and separate overload protection are all visible.
    expect(container.textContent).toContain("provider-alpha");
    expect(container.textContent).toContain("Сброс подписки");
    expect(container.textContent).toContain("tier-heavy");
    expect(container.textContent).toContain("Защита от перегрузки (отдельно от сброса подписки)");
    expect(container.textContent).toContain("Сглаживание перегрузки");
    expect(container.textContent).toContain("FIFO #14");
    expect(container.textContent).toContain("op-queue-1");

    // Switch to Повторы tab and verify local backoff shows no FIFO position.
    const retryingTab = container.querySelector<HTMLButtonElement>('[data-tab="retrying"]')!;
    await act(async () => {
      retryingTab.click();
    });
    await h.flush();
    expect(container.textContent).toContain("op-retry-1");
    expect(container.textContent).toContain("Без позиции FIFO до готовности");

    // Apply shared filters across tabs.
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

    // Switch to Активные and Требуют решения tabs.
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
    const h = await createTestHarness({
      owner: false,
      viewerActions: ["session.pool.summary", "session.pool.list"],
      onCall: (action) => {
        if (action === "session.pool.summary") return SAMPLE_SUMMARY;
        if (action === "session.pool.list") return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_POOLS };
        throw new Error(`unexpected action ${action}`);
      },
    });

    const page = h.registry.pages.find((p) => p.path === "/pools")!;
    const container = await h.render(createElement(PageView, { page, params: {}, search: {} }));

    expect(container.querySelector('[data-slot="summary-slots"]')?.textContent).toBe("5/12");
    expect(container.textContent).toContain("provider-alpha");
    expect(container.querySelector('[data-slot="operations-restricted"]')).not.toBeNull();
    expect(h.calls.some((c) => c.action === "session.pool.operations")).toBe(false);
    expect(container.textContent).not.toContain("op-queue-1");
  });

  test("stale generation conflict on probe shows conflict alert and triggers immediate refetch", async () => {
    let listCalls = 0;
    let summaryCalls = 0;
    const h = await createTestHarness({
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
          throw new HostCallError("session.pool.probe", 409, "stale generation expected 7 got 8", "conflict");
        }
        return {};
      },
    });

    const page = h.registry.pages.find((p) => p.path === "/pools")!;
    const container = await h.render(createElement(PageView, { page, params: {}, search: {} }));
    const beforeListCalls = listCalls;
    const beforeSummaryCalls = summaryCalls;

    // Open guarded probe dialog on provider-alpha card.
    const probeBtn = container.querySelector<HTMLButtonElement>('[data-pool="provider-alpha"] button[data-slot="button"]')!;
    expect(probeBtn.textContent).toContain("Проверить слот");
    await act(async () => {
      probeBtn.click();
    });

    const dialog = container.querySelector('[data-slot="pool-control-dialog"]');
    expect(dialog).not.toBeNull();
    const reasonInput = dialog!.querySelector<HTMLInputElement>('input[name="reason"]')!;
    await act(async () => {
      setInputValue(reasonInput, "verify reset elapsed");
    });

    const submitBtn = dialog!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submitBtn.click();
    });
    await h.flush();

    const probeCall = h.calls.find((c) => c.action === "session.pool.probe");
    expect(probeCall?.input).toMatchObject({
      scope: "pool:provider-alpha",
      expectedGeneration: 7,
      reason: "verify reset elapsed",
    });
    expect(typeof (probeCall?.input as { key?: unknown }).key).toBe("string");

    // Conflict notice shown AND queries refetched!
    expect(container.querySelector('[data-slot="control-conflict"]')?.textContent).toContain("Состояние изменилось");
    expect(listCalls).toBeGreaterThan(beforeListCalls);
    expect(summaryCalls).toBeGreaterThan(beforeSummaryCalls);
  });

  test("release and resolve controls pass CAS generation/revision + key + reason + evidenceRef, and stale stream disables controls", async () => {
    const h = await createTestHarness({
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

    const page = h.registry.pages.find((p) => p.path === "/pools")!;
    const container = await h.render(createElement(PageView, { page, params: {}, search: {} }));

    // 1. Release held pool provider-beta.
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

    // 2. Resolve uncertain operation on "Требуют решения" tab.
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

    // 3. Stale stream dims page & disables all control buttons.
    await act(async () => {
      h.setStreamStatus("retrying");
    });
    expect(container.querySelector('[data-slot="pools-page"]')?.getAttribute("data-stale")).toBe("true");
    expect(container.querySelector('[data-slot="pools-stale-banner"]')).not.toBeNull();
    const disabledControls = [...container.querySelectorAll<HTMLButtonElement>('[data-pool="provider-beta"] button')].filter((b) =>
      b.textContent?.includes("Снять удержание"),
    );
    expect(disabledControls[0]?.disabled).toBe(true);
  });

  test("stale revision conflict on operation.resolve shows conflict alert and refreshes operations", async () => {
    let opCalls = 0;
    const h = await createTestHarness({
      onCall: (action, input) => {
        if (action === "session.pool.summary") return SAMPLE_SUMMARY;
        if (action === "session.pool.list") return { asOf: BASE_AS_OF, rev: 4, items: SAMPLE_POOLS };
        if (action === "session.pool.operations") {
          opCalls += 1;
          const tab = (input as { tab?: string }).tab ?? "queue";
          return { asOf: BASE_AS_OF, rev: 4 + opCalls, items: SAMPLE_OPERATIONS[tab] ?? [] };
        }
        if (action === "session.operation.resolve") {
          throw new HostCallError("session.operation.resolve", 409, "stale revision expectedRev 9", "conflict");
        }
        return {};
      },
    });

    const page = h.registry.pages.find((p) => p.path === "/pools")!;
    const container = await h.render(createElement(PageView, { page, params: {}, search: {} }));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tab="resolve"]')!.click();
    });
    await h.flush();
    const beforeOpCalls = opCalls;

    const resolveBtn = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="operation-row"] button')].find((b) =>
      b.textContent?.includes("Решить"),
    )!;
    await act(async () => {
      resolveBtn.click();
    });
    const dialog = container.querySelector('[data-slot="pool-control-dialog"]')!;
    await act(async () => {
      setInputValue(dialog.querySelector<HTMLInputElement>('input[name="evidenceRef"]')!, "audit:checked");
      setInputValue(dialog.querySelector<HTMLInputElement>('input[name="reason"]')!, "resolve stale test");
    });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    await h.flush();

    expect(container.querySelector('[data-slot="control-conflict"]')?.textContent).toContain("Состояние изменилось");
    expect(opCalls).toBeGreaterThan(beforeOpCalls);
  });

  test("PoolsTile renders host-wide counts independent of home project filter", async () => {
    const h = await createTestHarness({
      onCall: (action) => {
        if (action === "session.pool.summary") return SAMPLE_SUMMARY;
        if (action === "session.list") return { sessions: [], total: 0 };
        return {};
      },
    });

    const container = await h.render(
      createElement(Slot, {
        name: "home.tile",
        props: { project: "/synthetic/other-project" },
      }),
    );

    const tile = container.querySelector('[data-slot="pools-tile"]');
    expect(tile).not.toBeNull();
    expect(tile?.textContent).toContain("Весь хост");
    expect(tile?.textContent).toContain("5/12");
    expect(tile?.textContent).toContain("+1 без лимита");
    expect(tile?.querySelector('a[href="/pools"]')).not.toBeNull();
  });
});
