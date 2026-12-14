import { describe, expect, test } from "bun:test";

import { principalId } from "@niwa-labs/core";
import type { Change, Commit, ReadContext } from "@niwa-labs/surface/contract";

import { TimerCreated, TimerFired, TimerPaused } from "../src/records.ts";
import { createTimersSurface, timersUiModule, type TimerSurfaceRow } from "../src/surface.ts";
import timersUiBundle from "../src/ui/index.tsx";

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" },
    grant: "owner",
    policy: "owner",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

describe("timer surface", () => {
  test("snapshot, lookup, keyed affected(), listen(), nextChangeAt, and both slices", () => {
    const now = 1_700_000_000_000;
    const rows = new Map<string, TimerSurfaceRow>([
      [
        "daily-digest",
        {
          name: "daily-digest",
          description: "Daily digest summary",
          schedule: { kind: "daily", time: "09:00" },
          status: "active",
          nextDue: now + 3_600_000,
          source: "static",
          consecutiveFailures: 0,
        },
      ],
      [
        "sync-job",
        {
          name: "sync-job",
          description: "Sync remote state",
          schedule: { kind: "every", ms: 300_000 },
          status: "error_paused",
          nextDue: null,
          source: "dynamic",
          owner: { kind: "agent", id: principalId("rin") },
          consecutiveFailures: 3,
          lastError: "network timeout",
          autoPauseAfter: 3,
        },
      ],
    ]);

    let gen = 0;
    const listeners = new Set<(keys?: readonly string[], generation?: number) => void>();
    const emitChange = (keys?: readonly string[]) => {
      gen += 1;
      for (const l of listeners) l(keys, gen);
    };

    const { source, slices } = createTimersSurface({
      listAll: () => [...rows.values()],
      findByName: (name) => rows.get(name),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      generation: () => gen,
    });

    const at = { seq: 1, at: now };
    expect(source.snapshot("default", at).rows.map((r) => r.name).sort()).toEqual(["daily-digest", "sync-job"]);
    expect(source.lookup(["sync-job"], at).rows.map((r) => r.name)).toEqual(["sync-job"]);

    // Keyed invalidation for timer records and empty for unrelated commits.
    const unrelated: Commit = { seq: 2, at, records: [{ type: "task.created", data: { id: "task-1" } }] };
    expect(source.affected(unrelated)).toEqual([]);
    expect(source.affected({ seq: 3, at, records: [{ type: TimerFired.name, data: { timer: "daily-digest" } }] })).toEqual([
      { kind: "keys", keys: ["daily-digest"] },
    ]);
    expect(source.affected({ seq: 4, at, records: [{ type: TimerPaused.name, data: { name: "sync-job" } }] })).toEqual([
      { kind: "keys", keys: ["sync-job"] },
    ]);
    expect(source.affected({ seq: 5, at, records: [{ type: TimerCreated.name, data: { name: "new-one" } }] })).toEqual([
      { kind: "keys", keys: ["new-one"] },
    ]);

    // In-memory scheduler listen() fires with keyed change and generation.
    const received: Array<{ change: Change<string>; generation: number }> = [];
    const dispose = source.listen!((change, generation) => received.push({ change, generation }));
    emitChange(["daily-digest"]);
    expect(received).toEqual([{ change: { kind: "keys", keys: ["daily-digest"] }, generation: 1 }]);
    dispose();

    // Slices: timers.next & timers.errors
    const nextSlice = slices.find((s) => s.id === "timers.next")!;
    const errorsSlice = slices.find((s) => s.id === "timers.errors")!;
    const ownerAuth = makeAuth();

    const safeDaily = source.visible(ownerAuth, rows.get("daily-digest")!)!;
    const safeSync = source.visible(ownerAuth, rows.get("sync-job")!)!;
    expect(source.nextChangeAt?.(safeDaily, now)).toBe(now + 3_600_000);
    expect(source.nextChangeAt?.(safeSync, now)).toBeUndefined();

    expect(nextSlice.select?.(safeDaily, { auth: ownerAuth, scope: { kind: "global" }, now })).toBe(true);
    expect(nextSlice.select?.(safeSync, { auth: ownerAuth, scope: { kind: "global" }, now })).toBe(false);
    const nextItem = nextSlice.project(safeDaily, { auth: ownerAuth, scope: { kind: "global" }, now });
    expect(nextItem?.measures).toEqual([{ kind: "time", at: now + 3_600_000, meaning: "fire" }]);
    expect(nextItem?.nextChangeAt).toBe(now + 3_600_000);

    expect(errorsSlice.select?.(safeDaily, { auth: ownerAuth, scope: { kind: "global" }, now })).toBe(false);
    expect(errorsSlice.select?.(safeSync, { auth: ownerAuth, scope: { kind: "global" }, now })).toBe(true);
    const errItem = errorsSlice.project(safeSync, { auth: ownerAuth, scope: { kind: "global" }, now });
    expect(errItem?.severity).toBe("urgent");
    expect(errItem?.measures).toEqual([{ kind: "count", value: 3, total: 3, label: "ошибок" }]);
  });

  test("visible() enforces owner vs dynamic-owner auth-before-count and publicLine redaction", () => {
    const staticRow: TimerSurfaceRow = {
      name: "host-cleanup",
      description: "Host cleanup",
      schedule: { kind: "every", ms: 60_000 },
      status: "active",
      nextDue: 5000,
      source: "static",
      consecutiveFailures: 0,
    };
    const rinRow: TimerSurfaceRow = {
      name: "rin-ping",
      description: "Rin private reminder",
      schedule: { kind: "every", ms: 60_000 },
      status: "error_paused",
      nextDue: null,
      source: "dynamic",
      owner: { kind: "agent", id: principalId("rin") },
      consecutiveFailures: 2,
      lastError: "secret token rejected",
    };
    const otherRow: TimerSurfaceRow = {
      name: "ops-ping",
      description: "Ops check",
      schedule: { kind: "every", ms: 60_000 },
      status: "active",
      nextDue: 9000,
      source: "dynamic",
      owner: { kind: "agent", id: principalId("ops") },
      consecutiveFailures: 0,
    };

    const { source } = createTimersSurface({
      listAll: () => [staticRow, rinRow, otherRow],
      findByName: (name) => [staticRow, rinRow, otherRow].find((r) => r.name === name),
    });

    const all = [staticRow, rinRow, otherRow];

    // Unauthorized caller sees zero rows.
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      principal: { kind: "agent", id: "rin" },
      canCall: () => false,
    });
    expect(all.map((r) => source.visible(unauth, r)).filter(Boolean)).toEqual([]);

    // Non-owner agent with timer.list sees ONLY its own dynamic timers (not static, not other agent).
    const rinAuth = makeAuth({
      isOwner: false,
      audience: "model",
      principal: { kind: "agent", id: "rin" },
      canCall: (action) => action === "timer.list",
    });
    const visibleRin = all.map((r) => source.visible(rinAuth, r)).filter((r): r is NonNullable<typeof r> => r !== null);
    expect(visibleRin.map((r) => r.name)).toEqual(["rin-ping"]);

    // publicLine redacts description and lastError.
    const pub = source.visible(makeAuth({ audience: "publicLine" }), rinRow)!;
    expect(pub.redacted).toBe(true);
    expect(pub.description).toBeUndefined();
    expect(pub.lastError).toBeUndefined();
  });

  test("UI_MODULE manifest screen IDs match UiModuleBundle exports", () => {
    const mod = timersUiModule();
    expect(mod.id).toBe("timers");
    expect(timersUiBundle.id).toBe("timers");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(timersUiBundle.screens).sort());
  });
});
