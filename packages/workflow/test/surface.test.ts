import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  AccessGranted,
  CORE_TYPES,
  grant,
  principalOf,
  recordId,
  seq,
  type Caller,
  type JournalReader,
  type Principal,
  type StoredRecord,
} from "@niwa-labs/core";
import {
  RequestAnswered,
  RequestCreated,
  RequestId,
} from "@niwa-labs/requests/records";
import {
  SessionStarted,
  SessionToolDelta,
  SessionTurnStarted,
} from "@niwa-labs/sessions/records";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  formatTarget,
  target,
  type Audience,
  type Commit,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
} from "@niwa-labs/surface/contract";

import {
  PhaseEntered,
  RunFinished,
  RunId,
  RunPauseRequested,
  RunPaused,
  RunRequested,
  RunStarted,
  StepSettled,
  StepStarted,
  WorkflowId,
  WorkflowRegistered,
  WorkflowVersion,
} from "../src/records.ts";
import { RunStore } from "../src/run-store.ts";
import {
  createWorkflowSurface,
  workflowRequestDecisionKey,
  workflowRunDecisionKey,
  workflowUiModule,
} from "../src/surface.ts";
import uiBundle from "../src/ui/index.tsx";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class MemoryJournal implements JournalReader {
  readonly rows: StoredRecord[] = [];

  append(type: string, data: unknown, at = 1_700_000_000_000 + this.rows.length * 1000): StoredRecord {
    const id = recordId(`rec-${String(this.rows.length + 1)}`);
    const row: StoredRecord = {
      seq: seq(this.rows.length + 1),
      id,
      stream: "main" as StoredRecord["stream"],
      type: type as StoredRecord["type"],
      schema: 1,
      root: id,
      cause: null,
      data,
      actor: { kind: "host" },
      at: at as StoredRecord["at"],
    };
    this.rows.push(row);
    return row;
  }

  get(id: StoredRecord["id"]): StoredRecord | undefined {
    return this.rows.find((row) => row.id === id);
  }

  since(from: StoredRecord["seq"], types?: StoredRecord["type"][], limit?: number): StoredRecord[] {
    const filtered = this.rows.filter(
      (row) => row.seq > from && (types === undefined || types.includes(row.type)),
    );
    return limit === undefined ? filtered : filtered.slice(0, limit);
  }

  find(q: { type?: string; field?: string; equals?: unknown; after?: number }): StoredRecord[] {
    return this.rows.filter((row) => {
      if (q.type !== undefined && row.type !== q.type) return false;
      if (q.after !== undefined && Number(row.seq) <= q.after) return false;
      if (q.field !== undefined && (row.data as Record<string, unknown>)[q.field] !== q.equals) return false;
      return true;
    });
  }

  last(): StoredRecord["seq"] {
    return seq(this.rows.length);
  }

  query(): never {
    throw new Error("Unexpected query");
  }

  tail(): never {
    throw new Error("Unexpected tail");
  }
}

function makeAuth(opts: {
  readonly caller?: Caller;
  readonly principal?: Principal;
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly scope?: ResolvedScope;
  readonly allowed?: readonly string[];
}): ReadContext {
  const isOwner = opts.isOwner ?? false;
  const principal = opts.principal ?? (isOwner ? principalOf("owner", "owner") : principalOf("client", "anon"));
  const caller: Caller =
    opts.caller ??
    (isOwner ? { kind: "host" } : { kind: "client", id: String(principal.id), principal });
  const allowedSet = new Set(opts.allowed ?? []);
  return {
    caller,
    principal,
    grant: isOwner ? "unlimited" : grant([...allowedSet].map((name) => `call:${name}`)),
    policy: "p1",
    audience: opts.audience ?? (isOwner ? "owner" : "delegate"),
    scope: opts.scope ?? { kind: "global" },
    isOwner,
    canCall: (action) => isOwner || allowedSet.has(action),
    canEmit: () => isOwner,
  };
}

function snap(journal: MemoryJournal, at = 1_700_000_100_000): ReadSnapshot {
  return { seq: Number(journal.last()), at, journal };
}

function commitOf(records: readonly StoredRecord[]): Commit {
  return { records, seq: Number(records.at(-1)?.seq ?? 0) };
}

describe("workflow surface sources, slices, and UI module", () => {
  test("workflows.runs.source projects active/paused/failed runs with phase measure and omits finished-done runs", async () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const surface = createWorkflowSurface({ store, journal: () => journal });

    const runRunning = RunId.parse("run-aaaaaa");
    const runPaused = RunId.parse("run-bbbbbb");
    const runFailed = RunId.parse("run-cccccc");
    const runDone = RunId.parse("run-dddddd");

    const phases = [{ title: "Plan" }, { title: "Build" }, { title: "Ship" }];
    journal.append(RunRequested.name, {
      run: runRunning,
      file: "/work/proj/deploy.ts",
      args: {},
      label: "Deploy service",
      directory: "/work/proj",
      phases,
    });
    journal.append(RunStarted.name, {
      run: runRunning,
      file: "/work/proj/deploy.ts",
      args: {},
      label: "Deploy service",
      directory: "/work/proj",
      phases,
    });
    journal.append(PhaseEntered.name, { run: runRunning, branch: "", phase: "Build" });

    journal.append(RunRequested.name, { run: runPaused, file: "/work/proj/review.ts", args: {}, label: "PR Review" });
    journal.append(RunStarted.name, { run: runPaused, file: "/work/proj/review.ts", args: {}, label: "PR Review" });
    journal.append(RunPaused.name, {
      run: runPaused,
      reason: "step check failed",
      key: "label:check",
      attempt: 1,
      choices: ["retry", "skip", "cancel"],
    });

    journal.append(RunRequested.name, { run: runFailed, file: "/work/proj/bad.ts", args: {}, label: "Broken flow" });
    journal.append(RunFinished.name, {
      run: runFailed,
      outcome: {
        status: "failed",
        error: { code: "output-invalid", message: "missing summary", issues: [] },
      },
    });

    journal.append(RunRequested.name, { run: runDone, file: "/work/proj/ok.ts", args: {}, label: "Completed flow" });
    journal.append(RunFinished.name, {
      run: runDone,
      outcome: { status: "done", result: { ok: true } },
    });

    const batch = await surface.runsSource.snapshot("default", snap(journal));
    expect(batch.rows.map((r) => r.run).sort()).toEqual([runRunning, runPaused, runFailed].sort());

    const ownerAuth = makeAuth({ isOwner: true });
    const runsSlice = surface.slices.find((s) => s.id === "workflows.runs")!;
    const items = batch.rows
      .map((row) => surface.runsSource.visible(ownerAuth, row))
      .filter((safe): safe is NonNullable<typeof safe> => safe !== null)
      .filter((safe) => runsSlice.select?.(safe, { auth: ownerAuth, scope: ownerAuth.scope, audience: "owner", now: 1_700_000_100_000 }) ?? true)
      .map((safe) => runsSlice.project(safe, { auth: ownerAuth, scope: ownerAuth.scope, audience: "owner", now: 1_700_000_100_000 })!);

    const runningItem = items.find((i) => i.subject.kind === "run" && i.subject.id === runRunning)!;
    expect(runningItem.title).toBe("Deploy service");
    expect(formatTarget(runningItem.open)).toBe(`niwa://entity/run/${runRunning}`);
    expect(runningItem.measures).toContainEqual({ kind: "phase", name: "Build", step: 2, total: 3 });
    expect(runningItem.commands).toContain("workflow.stop");
    expect(runningItem.commands).toContain("workflow.revise");

    const pausedItem = items.find((i) => i.subject.kind === "run" && i.subject.id === runPaused)!;
    expect(pausedItem.severity).toBe("act");
    expect(pausedItem.decisionKey).toBe(workflowRunDecisionKey(runPaused));
    expect(pausedItem.commands).toContain("workflow.resume");
    expect(pausedItem.commands).toContain("workflow.revise");

    const failedItem = items.find((i) => i.subject.kind === "run" && i.subject.id === runFailed)!;
    expect(failedItem.severity).toBe("act");
    expect(failedItem.short).toBe("Ошибка");
    expect(failedItem.commands).toContain("workflow.revise");
  });

  test("keyed affected() invalidation on runsSource and waitsSource: updating run B NEVER re-reads run A", async () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const surface = createWorkflowSurface({ store, journal: () => journal });

    const runA = RunId.parse("run-111111");
    const runB = RunId.parse("run-222222");
    const reqB = RequestId.parse("req-222222");

    journal.append(RunRequested.name, { run: runA, file: "/work/a.ts", args: {}, label: "Run A" });
    journal.append(RunStarted.name, { run: runA, file: "/work/a.ts", args: {}, label: "Run A" });
    journal.append(StepStarted.name, {
      run: runA,
      key: "label:nap-a",
      attempt: 1,
      action: "timer.sleep",
      input: {},
      inputHash: "h-a",
      operationId: "op-a",
      wait: { kind: "timer", wakeAt: 1_700_000_500_000 },
    });

    journal.append(RunRequested.name, { run: runB, file: "/work/b.ts", args: {}, label: "Run B" });
    journal.append(RunStarted.name, { run: runB, file: "/work/b.ts", args: {}, label: "Run B" });
    journal.append(RequestCreated.name, {
      id: reqB,
      to: { kind: "owner" },
      from: { kind: "client", id: `run:${runB}` },
      question: "approval",
      input: { kind: "text", title: "Ship B?" },
    });
    journal.append(StepStarted.name, {
      run: runB,
      key: "label:ask-b",
      attempt: 1,
      action: "request.ask",
      input: {},
      inputHash: "h-b",
      operationId: "op-b",
      wait: { kind: "request", requestId: reqB },
    });

    await surface.runsSource.snapshot("default", snap(journal));
    await surface.waitsSource.snapshot("default", snap(journal));

    // Spy on store.get AFTER initial snapshots.
    const getSpy = spyOn(store, "get");

    // 1. Update run B only (phase entered) -> keyed invalidation for run B ONLY.
    const recPhaseB = journal.append(PhaseEntered.name, { run: runB, branch: "", phase: "Verify" });
    const runChanges = surface.runsSource.affected(commitOf([recPhaseB]));
    expect(runChanges).toEqual([{ kind: "keys", keys: [runB] }]);
    await surface.runsSource.lookup(runChanges[0]!.kind === "keys" ? runChanges[0]!.keys : [], snap(journal));
    expect(getSpy.mock.calls.some(([id]) => id === runA)).toBe(false);
    expect(getSpy.mock.calls.some(([id]) => id === runB)).toBe(true);

    // 2. Answer reqB -> keyed invalidation on waitsSource for run B ONLY (NEVER reads run A).
    getSpy.mockClear();
    const recAnsB = journal.append(RequestAnswered.name, { id: reqB, answer: { text: "yes" } });
    const waitChanges = surface.waitsSource.affected(commitOf([recAnsB]));
    expect(waitChanges).toHaveLength(1);
    expect(waitChanges[0]!.kind).toBe("keys");
    if (waitChanges[0]!.kind === "keys") {
      expect(waitChanges[0]!.keys.every((k) => k.includes(runB))).toBe(true);
      const lookupRes = await surface.waitsSource.lookup(waitChanges[0]!.keys, snap(journal));
      // Request wait for run B is now closed -> absent from lookup result so SourceManager deletes it.
      expect(lookupRes.rows).toHaveLength(0);
    }
    expect(getSpy.mock.calls.some(([id]) => id === runA)).toBe(false);
    expect(getSpy.mock.calls.some(([id]) => id === runB)).toBe(true);

    // 3. Finish run B -> runsSource keyed lookup omits run B without touching run A.
    getSpy.mockClear();
    const recFinB = journal.append(RunFinished.name, { run: runB, outcome: { status: "done", result: null } });
    const finChanges = surface.runsSource.affected(commitOf([recFinB]));
    expect(finChanges).toEqual([{ kind: "keys", keys: [runB] }]);
    const finLookup = await surface.runsSource.lookup([runB], snap(journal));
    expect(finLookup.rows).toHaveLength(0);
    expect(getSpy.mock.calls.some(([id]) => id === runA)).toBe(false);

    // 4. Catalogue registration emits zero run/wait invalidations (no reset!).
    const recReg = journal.append(WorkflowRegistered.name, {
      workflow: WorkflowId.parse("wf-abcdef"),
      version: WorkflowVersion.parse("a".repeat(64)),
      file: "/work/c.ts",
      description: "Demo workflow",
      contract: "b".repeat(64),
      uses: [],
      calls: [],
    });
    expect(surface.runsSource.affected(commitOf([recReg]))).toEqual([]);
    expect(surface.waitsSource.affected(commitOf([recReg]))).toEqual([]);

    getSpy.mockRestore();
  });

  test("workflows.waits canonical decisionKey: request:<id> with related ref vs run:<id> on paused run, plus nextChangeAt on timers", async () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const surface = createWorkflowSurface({ store, journal: () => journal });

    const runReq = RunId.parse("run-a00001");
    const runPause = RunId.parse("run-b00002");
    const runTimer = RunId.parse("run-c00003");
    const runSess = RunId.parse("run-d00004");
    const reqId = RequestId.parse("req-abc123");
    const now = 1_700_000_100_000;
    const wakeAt = now + 120_000;
    const reqDeadline = now + 30 * 60_000;

    // 1. Run waiting on a Niwa request
    journal.append(RunRequested.name, { run: runReq, file: "/work/req.ts", args: {}, label: "Needs Approval" });
    journal.append(RequestCreated.name, {
      id: reqId,
      to: { kind: "owner" },
      from: { kind: "client", id: `run:${runReq}` },
      question: "deploy.confirm",
      input: { kind: "text", title: "Deploy prod?" },
      deadline: reqDeadline,
    });
    journal.append(StepStarted.name, {
      run: runReq,
      key: "label:confirm",
      attempt: 1,
      action: "request.ask",
      input: {},
      inputHash: "h1",
      operationId: "op1",
      wait: { kind: "request", requestId: reqId, wakeAt: reqDeadline },
    });

    // 2. Run paused on human action without a single request id
    journal.append(RunRequested.name, { run: runPause, file: "/work/pause.ts", args: {}, label: "Manual Review" });
    journal.append(RunStarted.name, { run: runPause, file: "/work/pause.ts", args: {}, label: "Manual Review" });
    journal.append(RunPauseRequested.name, { run: runPause });

    // 3. Run waiting on a timer wakeup
    journal.append(RunRequested.name, { run: runTimer, file: "/work/timer.ts", args: {}, label: "Cooldown Flow" });
    journal.append(StepStarted.name, {
      run: runTimer,
      key: "label:nap",
      attempt: 1,
      action: "timer.sleep",
      input: {},
      inputHash: "h2",
      operationId: "op2",
      wait: { kind: "timer", wakeAt },
    });

    // 4. Run waiting on a child session turn
    journal.append(RunRequested.name, { run: runSess, file: "/work/agent.ts", args: {}, label: "Agent Flow" });
    journal.append(StepStarted.name, {
      run: runSess,
      key: "label:worker",
      attempt: 1,
      action: "session.turn-wait",
      input: {},
      inputHash: "h3",
      operationId: "op3",
      wait: { kind: "session_turn", session: "claude s-work01", operation: "op-turn", turn: 2 },
    });

    const batch = await surface.waitsSource.snapshot("default", snap(journal, now));
    const ownerAuth = makeAuth({ isOwner: true });
    const waitsSlice = surface.slices.find((s) => s.id === "workflows.waits")!;

    const projected = batch.rows
      .map((row) => surface.waitsSource.visible(ownerAuth, row)!)
      .map((safe) => ({
        safe,
        item: waitsSlice.project(safe, { auth: ownerAuth, scope: ownerAuth.scope, audience: "owner", now })!,
      }));

    const reqEntry = projected.find((e) => e.safe.run === runReq)!;
    expect(reqEntry.item.decisionKey).toBe(workflowRequestDecisionKey(reqId));
    expect(reqEntry.item.decisionKey).toBe(`request:${reqId}`);
    expect(reqEntry.item.related).toEqual([{ kind: "request", id: reqId }]);
    expect(formatTarget(reqEntry.item.open)).toBe(`niwa://entity/run/${runReq}`);
    expect(reqEntry.item.nextChangeAt).toBe(reqDeadline - 10 * 60_000);
    expect(surface.waitsSource.nextChangeAt?.(reqEntry.safe, now)).toBe(reqDeadline - 10 * 60_000);

    const pauseEntry = projected.find((e) => e.safe.run === runPause)!;
    expect(pauseEntry.item.decisionKey).toBe(workflowRunDecisionKey(runPause));
    expect(pauseEntry.item.decisionKey).toBe(`run:${runPause}`);
    expect(pauseEntry.item.severity).toBe("act");
    expect(formatTarget(pauseEntry.item.open)).toBe(`niwa://entity/run/${runPause}`);

    const timerEntry = projected.find((e) => e.safe.run === runTimer)!;
    expect(timerEntry.item.decisionKey).toBeUndefined();
    expect(timerEntry.item.measures).toEqual([{ kind: "time", at: wakeAt, meaning: "fire" }]);
    expect(timerEntry.item.nextChangeAt).toBe(wakeAt);
    expect(surface.waitsSource.nextChangeAt?.(timerEntry.safe, now)).toBe(wakeAt);
    expect(surface.waitsSource.nextChangeAt?.(timerEntry.safe, wakeAt + 1)).toBeUndefined();

    const sessEntry = projected.find((e) => e.safe.run === runSess)!;
    expect(sessEntry.item.decisionKey).toBeUndefined();
    expect(sessEntry.item.related).toEqual([{ kind: "session", id: "s-work01" }]);
    expect(sessEntry.item.session).toBe("s-work01");
  });

  test("auth-before-count enforcement, starter isolation, realpath scope matching, and publicLine/model redaction", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-surface-"));
    tempDirs.push(tmp);
    const realRepo = join(tmp, "repo");
    const siblingRepo = join(tmp, "repo-extra");
    const subDir = join(realRepo, "packages", "app");
    const symlinkRepo = join(tmp, "repo-link");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siblingRepo, { recursive: true });
    symlinkSync(realRepo, symlinkRepo, "dir");

    const journal = new MemoryJournal();
    const store = new RunStore();
    const surface = createWorkflowSurface({ store, journal: () => journal });

    const runAlpha = RunId.parse("run-aa0001");
    const runBeta = RunId.parse("run-bb0002");
    const starterAlpha = principalOf("session", "s-alpha");
    const starterBeta = principalOf("session", "s-beta");

    journal.append(
      CORE_TYPES.accessGranted,
      AccessGranted.schema.parse({
        principal: principalOf("run", runAlpha),
        rules: [],
        parent: { principal: starterAlpha, grant: "g-alpha" },
      }),
    );
    journal.append(RunRequested.name, {
      run: runAlpha,
      file: join(realRepo, "secret-alpha.ts"),
      args: {},
      label: "Top Secret Launch Alpha",
      directory: symlinkRepo,
      phases: [{ title: "Confidential Customer Migration" }],
    });
    journal.append(RunStarted.name, {
      run: runAlpha,
      file: join(realRepo, "secret-alpha.ts"),
      args: {},
      label: "Top Secret Launch Alpha",
      directory: symlinkRepo,
      phases: [{ title: "Confidential Customer Migration" }],
    });
    journal.append(PhaseEntered.name, {
      run: runAlpha,
      branch: "",
      phase: "Confidential Customer Migration",
    });
    journal.append(RunPaused.name, {
      run: runAlpha,
      reason: "Private token expired in /secret/vault",
      key: "label:deploy",
      attempt: 1,
      choices: ["retry", "cancel"],
    });

    journal.append(
      CORE_TYPES.accessGranted,
      AccessGranted.schema.parse({
        principal: principalOf("run", runBeta),
        rules: [],
        parent: { principal: starterBeta, grant: "g-beta" },
      }),
    );
    journal.append(RunRequested.name, {
      run: runBeta,
      file: join(siblingRepo, "beta.ts"),
      args: {},
      label: "Beta Task",
      directory: siblingRepo,
    });

    const runBatch = await surface.runsSource.snapshot("default", snap(journal));
    const waitBatch = await surface.waitsSource.snapshot("default", snap(journal));

    // 1. Unprivileged caller sees ZERO runs and ZERO waits (auth-before-count).
    const anonAuth = makeAuth({ isOwner: false, principal: principalOf("client", "stranger"), allowed: [] });
    expect(runBatch.rows.map((r) => surface.runsSource.visible(anonAuth, r)).filter(Boolean)).toHaveLength(0);
    expect(waitBatch.rows.map((r) => surface.waitsSource.visible(anonAuth, r)).filter(Boolean)).toHaveLength(0);

    // 2. Downgraded owner token (isOwner: false, no grant) sees ZERO rows (fails closed).
    const downgradedOwner = makeAuth({
      isOwner: false,
      principal: principalOf("owner", "owner"),
      caller: { kind: "client", id: "tok-downgraded", principal: principalOf("owner", "owner") },
      allowed: [],
    });
    expect(runBatch.rows.map((r) => surface.runsSource.visible(downgradedOwner, r)).filter(Boolean)).toHaveLength(0);

    // 3. Starter `s-alpha` sees ONLY `runAlpha` (redacted for `model` audience), NEVER `runBeta`.
    const alphaModelAuth = makeAuth({
      isOwner: false,
      principal: starterAlpha,
      caller: { kind: "client", id: "c-alpha", principal: starterAlpha },
      audience: "model",
      allowed: [],
    });
    const visibleToAlpha = runBatch.rows.map((r) => surface.runsSource.visible(alphaModelAuth, r)).filter(Boolean);
    expect(visibleToAlpha).toHaveLength(1);
    expect(visibleToAlpha[0]!.run).toBe(runAlpha);
    expect(visibleToAlpha[0]!.redacted).toBe(true);
    expect(JSON.stringify(visibleToAlpha[0])).not.toContain("Top Secret Launch Alpha");
    expect(JSON.stringify(visibleToAlpha[0])).not.toContain("Confidential Customer Migration");
    expect(JSON.stringify(visibleToAlpha[0])).not.toContain("Private token expired");
    expect(JSON.stringify(visibleToAlpha[0])).not.toContain(realRepo);
    expect(JSON.stringify(visibleToAlpha[0])).not.toContain(symlinkRepo);

    // 4. Delegate with explicit `workflow.runs` grant sees both runs.
    const delegateAuth = makeAuth({
      isOwner: false,
      principal: principalOf("client", "ops-bot"),
      audience: "delegate",
      allowed: ["workflow.runs"],
    });
    expect(runBatch.rows.map((r) => surface.runsSource.visible(delegateAuth, r)).filter(Boolean)).toHaveLength(2);

    // 5. Owner narrowed to `publicLine` gets redacted rows + redacted items, while `inScope` still matches realpath!
    const publicOwnerAuth = makeAuth({ isOwner: true, audience: "publicLine" });
    const runsSlice = surface.slices.find((s) => s.id === "workflows.runs")!;
    const waitsSlice = surface.slices.find((s) => s.id === "workflows.waits")!;

    const safeAlpha = surface.runsSource.visible(
      publicOwnerAuth,
      runBatch.rows.find((r) => r.run === runAlpha)!,
    )!;
    expect(safeAlpha.redacted).toBe(true);
    expect(safeAlpha.directory).toBeUndefined();
    expect(JSON.stringify(safeAlpha)).not.toContain("Top Secret");
    expect(JSON.stringify(safeAlpha)).not.toContain(realRepo);

    const publicItem = runsSlice.project(safeAlpha, {
      auth: publicOwnerAuth,
      scope: { kind: "global" },
      audience: "publicLine",
      now: 1_700_000_100_000,
    })!;
    expect(publicItem.title).toBe(runAlpha);
    expect(publicItem.subtitle).toBeUndefined();
    expect(JSON.stringify(publicItem)).not.toContain("Top Secret");
    expect(JSON.stringify(publicItem)).not.toContain("Confidential");
    expect(JSON.stringify(publicItem)).not.toContain("Private token");

    const safeWaitAlpha = surface.waitsSource.visible(
      publicOwnerAuth,
      waitBatch.rows.find((r) => r.run === runAlpha)!,
    )!;
    const publicWaitItem = waitsSlice.project(safeWaitAlpha, {
      auth: publicOwnerAuth,
      scope: { kind: "global" },
      audience: "publicLine",
      now: 1_700_000_100_000,
    })!;
    expect(publicWaitItem.title).toBe(runAlpha);
    expect(publicWaitItem.subtitle).toBeUndefined();
    expect(publicWaitItem.decisionKey).toBe(`run:${runAlpha}`);

    // 6. Realpath directory boundary scope matching (symlink matches realRepo, never sibling `repo-extra`!).
    const safeBeta = surface.runsSource.visible(
      publicOwnerAuth,
      runBatch.rows.find((r) => r.run === runBeta)!,
    )!;
    const projectScope: ResolvedScope = {
      kind: "project",
      root: "r-repo",
      rootPath: realpathSync(realRepo),
      cwd: realpathSync(subDir),
    };
    expect(surface.runsSource.inScope?.(projectScope, safeAlpha)).toBe(true);
    expect(surface.runsSource.inScope?.(projectScope, safeBeta)).toBe(false);
    expect(surface.runsSource.inScope?.({ kind: "run", run: runBeta }, safeBeta)).toBe(true);
    expect(surface.runsSource.inScope?.({ kind: "run", run: runBeta }, safeAlpha)).toBe(false);
  });

  test("workflowUiModule() screen IDs and contracts match src/ui/index.tsx and surface offer keys are optional", () => {
    expect(SURFACE_SOURCE.optional).toBe(true);
    expect(GLANCE_SLICE.optional).toBe(true);
    expect(UI_MODULE.optional).toBe(true);

    const manifest = workflowUiModule();
    expect(manifest.id).toBe("workflow");
    expect(uiBundle.id).toBe(manifest.id);

    const manifestScreenIds = manifest.screens.map((s) => s.id).sort();
    const bundleScreenIds = Object.keys(uiBundle.screens).sort();
    expect(manifestScreenIds).toEqual(["workflow.run", "workflow.runs", "workflow.workflows"]);
    expect(bundleScreenIds).toEqual(manifestScreenIds);

    const runScreen = manifest.screens.find((s) => s.id === "workflow.run")!;
    expect(runScreen.owns).toBe("run");
    expect(runScreen.layouts).toEqual(["full", "pane", "card"]);
    const runsScreen = manifest.screens.find((s) => s.id === "workflow.runs")!;
    expect(runsScreen.layouts).toEqual(["full", "pane"]);
    const workflowsScreen = manifest.screens.find((s) => s.id === "workflow.workflows")!;
    expect(workflowsScreen.layouts).toEqual(["full", "pane"]);

    // Verify target roundtrip for workflow.run
    expect(formatTarget(target.entity("run", "run-abc123"))).toBe("niwa://entity/run/run-abc123");
  });

  test("workflows.runs populates Kimi CPM item.progress over phase/step DAG + attached session tool/round metrics", () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const runId = RunId.parse("run-c0ffee12");

    const phases = [{ title: "Research" }, { title: "Implement" }, { title: "Ship" }];
    journal.append(RunRequested.name, {
      run: runId,
      file: "/workspace/release.ts",
      args: {},
      label: "Release pipeline",
      phases,
    });
    journal.append(RunStarted.name, {
      run: runId,
      file: "/workspace/release.ts",
      args: {},
      label: "Release pipeline",
      phases,
    });
    journal.append(PhaseEntered.name, { run: runId, phase: "Research", branch: "" });
    journal.append(SessionStarted.name, {
      id: "s-111111",
      session: "claude res-1",
      run: runId,
    });
    journal.append(StepStarted.name, {
      run: runId,
      key: "research",
      attempt: 1,
      action: "session.turn",
      input: { session: "claude res-1" },
      inputHash: "h1",
      operationId: "op-res",
      phase: "Research",
      branch: "",
      wait: { kind: "session_turn", session: "claude res-1", operation: "op-res" },
    });
    journal.append(SessionToolDelta.name, {
      v: 1,
      id: "td-1",
      at: 1_700_000_001_000,
      rev: 1,
      session: "claude res-1",
      op: "op-res",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "r1", at: 1_700_000_001_000, ordinal: 1, final: false },
        { roundId: "r2", at: 1_700_000_002_000, ordinal: 2, final: true },
      ],
      entries: [
        { callId: "c1", roundId: "r1", tool: "read_file", started: 1000, ended: 1100, status: "done" },
        { callId: "c2", roundId: "r1", tool: "grep", started: 1100, ended: 1200, status: "done" },
      ],
    });
    journal.append(StepSettled.name, {
      run: runId,
      key: "research",
      attempt: 1,
      settledSeq: 1,
      outcome: { status: "completed", value: "ok" },
    });

    // Phase 2: Implement has TWO PARALLEL branches (`backend` 4 rounds active, `frontend` 2 rounds done)
    journal.append(PhaseEntered.name, { run: runId, phase: "Implement", branch: "backend" });
    journal.append(PhaseEntered.name, { run: runId, phase: "Implement", branch: "frontend" });
    journal.append(SessionStarted.name, {
      id: "s-222222",
      session: "claude be-1",
      run: runId,
    });
    journal.append(SessionStarted.name, {
      id: "s-333333",
      session: "codex fe-1",
      run: runId,
    });
    journal.append(StepStarted.name, {
      run: runId,
      key: "backend/code",
      attempt: 1,
      action: "session.turn",
      input: { session: "claude be-1" },
      inputHash: "h2",
      operationId: "op-be",
      phase: "Implement",
      branch: "backend",
      wait: { kind: "session_turn", session: "claude be-1", operation: "op-be" },
    });
    journal.append(StepStarted.name, {
      run: runId,
      key: "frontend/code",
      attempt: 1,
      action: "session.turn",
      input: { session: "codex fe-1" },
      inputHash: "h3",
      operationId: "op-fe",
      phase: "Implement",
      branch: "frontend",
      wait: { kind: "session_turn", session: "codex fe-1", operation: "op-fe" },
    });
    journal.append(SessionTurnStarted.name, { session: "claude be-1", turn: 1 });
    journal.append(SessionToolDelta.name, {
      v: 1,
      id: "td-2",
      at: 1_700_000_005_000,
      rev: 1,
      session: "claude be-1",
      op: "op-be",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "b1", at: 1000, ordinal: 1, final: false },
        { roundId: "b2", at: 2000, ordinal: 2, final: false },
        { roundId: "b3", at: 3000, ordinal: 3, final: false },
        { roundId: "b4", at: 4000, ordinal: 4, final: false },
      ],
      entries: [
        { callId: "bc1", roundId: "b1", tool: "edit_file", started: 1000, ended: 1200, status: "done" },
        { callId: "bc2", roundId: "b4", tool: "run_tests", started: 4000, status: "pending" },
      ],
    });
    journal.append(SessionToolDelta.name, {
      v: 1,
      id: "td-3",
      at: 1_700_000_006_000,
      rev: 1,
      session: "codex fe-1",
      op: "op-fe",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "f1", at: 1000, ordinal: 1, final: false },
        { roundId: "f2", at: 2000, ordinal: 2, final: true },
      ],
      entries: [
        { callId: "fc1", roundId: "f1", tool: "write_file", started: 1000, ended: 1500, status: "done" },
      ],
    });
    journal.append(StepSettled.name, {
      run: runId,
      key: "frontend/code",
      attempt: 1,
      settledSeq: 2,
      outcome: { status: "completed", value: "ok" },
    });

    const surface = createWorkflowSurface({ store, journal: () => journal });
    const at: ReadSnapshot = { seq: journal.rows.length, at: 1_700_000_010_000, journal };
    const snap = surface.runsSource.snapshot("default", at);
    expect(snap.rows).toHaveLength(1);

    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const safe = surface.runsSource.visible(ownerAuth, snap.rows[0]!)!;
    const runsSlice = surface.slices.find((s) => s.id === "workflows.runs")!;
    const item = runsSlice.project(safe, {
      auth: ownerAuth,
      scope: { kind: "global" },
      audience: "owner",
      now: 1_700_000_010_000,
    })!;

    expect(() => ItemSchema.parse(item)).not.toThrow();
    expect(item.progress).toBeDefined();
    // All realized steps are session-backed with exact rounds:
    // Research (2r) -> parallel [backend (4r active), frontend (2r done)] -> Ship (waiting 0r)
    // C = 2 + max(4, 2) = 6, W = 2 + 4 + 2 = 8, P = 8/6 = 1.33, toolCalls = 2 + 2 + 1 = 5
    expect(item.progress!.unit).toBe("rounds");
    expect(item.progress!.criticalSteps).toBe(6);
    expect(item.progress!.totalWork).toBe(8);
    expect(item.progress!.parallelism).toBe(1.33);
    expect(item.progress!.toolCalls).toBe(5);
    expect(item.progress!.done).toBe(1);
    expect(item.progress!.total).toBe(3);
    expect(item.progress!.bottleneck?.id).toBe("step:backend/code");
    expect(item.progress!.bottleneck?.owner).toBe("s-222222");
    expect(item.progress!.tree).toHaveLength(3);
    const implPhase = item.progress!.tree[1]!;
    expect(implPhase.title).toBe("Implement");
    expect(implPhase.critical).toBe(true);
    expect(implPhase.activeTool).toBe("run_tests");
    expect(implPhase.children?.find((c) => c.id === "step:backend/code")?.critical).toBe(true);
    expect(implPhase.children?.find((c) => c.id === "step:frontend/code")?.critical).toBeUndefined();

    // Without historical completed runs, no estimates are invented.
    expect(item.progress!.estimatedCalls).toBeUndefined();
    expect(item.progress!.estimatedRounds).toBeUndefined();
    expect(item.progress!.estimateSource).toBeUndefined();

    // Keyed invalidation: SessionToolDelta invalidates ONLY the owning run!
    const deltaCommit: Commit = {
      seq: journal.rows.length + 1,
      at,
      records: [{ type: SessionToolDelta.name, data: { session: "claude be-1" } }],
    };
    expect(surface.runsSource.affected(deltaCommit)).toEqual([{ kind: "keys", keys: [runId] }]);

    // publicLine drops tree & activeTool while keeping safe aggregates
    const pubAuth = makeAuth({ isOwner: true, audience: "publicLine" });
    const pubSafe = surface.runsSource.visible(pubAuth, snap.rows[0]!)!;
    expect(pubSafe.progress?.tree).toEqual([]);
    expect(pubSafe.progress?.criticalSteps).toBe(6);
    expect(pubSafe.progress?.toolCalls).toBe(5);
    expect(JSON.stringify(pubSafe.progress)).not.toContain("run_tests");
    expect(JSON.stringify(pubSafe.progress)).not.toContain("Implement");
  });

  test("workflows.runs computes median historical estimatedCalls/estimatedRounds per workflow+phase (#558)", () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const phases = [{ title: "Research" }, { title: "Implement" }];
    const wfId = WorkflowId.parse("wf-dead01");

    const addCompletedRun = (
      hex: string,
      workflow: WorkflowId,
      implRounds: number,
      implCalls: number,
    ) => {
      const rId = RunId.parse(`run-${hex}`);
      const sRef = `claude h-${hex}`;
      const sId = `s-${hex}`;
      journal.append(RunRequested.name, {
        run: rId,
        workflow,
        file: `/workspace/${workflow}.ts`,
        args: {},
        label: `Done ${hex}`,
        phases,
      });
      journal.append(RunStarted.name, {
        run: rId,
        workflow,
        file: `/workspace/${workflow}.ts`,
        args: {},
        label: `Done ${hex}`,
        phases,
      });
      journal.append(SessionStarted.name, { id: sId, session: sRef, run: rId });
      journal.append(StepStarted.name, {
        run: rId,
        key: "impl",
        attempt: 1,
        action: "session.turn",
        input: { session: sRef },
        inputHash: `h-${hex}`,
        operationId: `op-${hex}`,
        phase: "Implement",
        branch: "",
        wait: { kind: "session_turn", session: sRef, operation: `op-${hex}` },
      });
      journal.append(SessionToolDelta.name, {
        v: 1,
        id: `td-${hex}`,
        at: 1_700_000_001_000,
        rev: 1,
        session: sRef,
        op: `op-${hex}`,
        attempt: 1,
        turn: 1,
        coverage: "full",
        rounds: Array.from({ length: implRounds }, (_, i) => ({
          roundId: `r-${String(i + 1)}`,
          at: 1000 + i,
          ordinal: i + 1,
          final: i + 1 === implRounds,
        })),
        entries: Array.from({ length: implCalls }, (_, i) => ({
          callId: `c-${String(i + 1)}`,
          roundId: "r-1",
          tool: "edit_file",
          started: 1000 + i,
          ended: 1001 + i,
          status: "done",
        })),
      });
      journal.append(StepSettled.name, {
        run: rId,
        key: "impl",
        attempt: 1,
        settledSeq: 1,
        outcome: { status: "completed", value: "ok" },
      });
      journal.append(RunFinished.name, {
        run: rId,
        outcome: { status: "done", result: null },
      });
    };

    // 3 completed historical runs of `wf-deploy`:
    // rounds = [3, 5, 11] -> median 5; calls = [8, 14, 30] -> median 14.
    addCompletedRun("aa0001", wfId, 3, 8);
    addCompletedRun("aa0002", wfId, 5, 14);
    addCompletedRun("aa0003", wfId, 11, 30);
    // Unrelated workflow run with huge numbers MUST NOT pollute `wf-dead01` medians!
    addCompletedRun("bb0009", WorkflowId.parse("wf-beef02"), 99, 999);

    // Now start an active run of `wf-deploy` in phase "Implement".
    const activeRun = RunId.parse("run-cc0001");
    journal.append(RunRequested.name, {
      run: activeRun,
      workflow: wfId,
      file: "/workspace/wf-deploy.ts",
      args: {},
      label: "Active deploy",
      phases,
    });
    journal.append(RunStarted.name, {
      run: activeRun,
      workflow: wfId,
      file: "/workspace/wf-deploy.ts",
      args: {},
      label: "Active deploy",
      phases,
    });
    journal.append(PhaseEntered.name, { run: activeRun, phase: "Implement", branch: "" });
    journal.append(SessionStarted.name, { id: "s-cc0001", session: "claude act-1", run: activeRun });
    journal.append(StepStarted.name, {
      run: activeRun,
      key: "impl",
      attempt: 1,
      action: "session.turn",
      input: { session: "claude act-1" },
      inputHash: "h-act",
      operationId: "op-act",
      phase: "Implement",
      branch: "",
      wait: { kind: "session_turn", session: "claude act-1", operation: "op-act" },
    });
    journal.append(SessionToolDelta.name, {
      v: 1,
      id: "td-act",
      at: 1_700_000_005_000,
      rev: 1,
      session: "claude act-1",
      op: "op-act",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "r-1", at: 1000, ordinal: 1, final: false },
        { roundId: "r-2", at: 1001, ordinal: 2, final: false },
      ],
      entries: Array.from({ length: 10 }, (_, i) => ({
        callId: `ac-${String(i + 1)}`,
        roundId: "r-1",
        tool: "edit_file",
        started: 1000 + i,
        ended: i === 9 ? undefined : 1001 + i,
        status: i === 9 ? "pending" : "done",
      })),
    });

    const surface = createWorkflowSurface({ store, journal: () => journal });
    const at: ReadSnapshot = { seq: journal.rows.length, at: 1_700_000_010_000, journal };
    const snap = surface.runsSource.snapshot("default", at);
    expect(snap.rows).toHaveLength(1);

    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const safe = surface.runsSource.visible(ownerAuth, snap.rows[0]!)!;
    const runsSlice = surface.slices.find((s) => s.id === "workflows.runs")!;
    const item = runsSlice.project(safe, {
      auth: ownerAuth,
      scope: { kind: "global" },
      audience: "owner",
      now: 1_700_000_010_000,
    })!;

    expect(() => ItemSchema.parse(item)).not.toThrow();
    expect(item.progress?.estimatedRounds).toBe(5);
    expect(item.progress?.estimatedCalls).toBe(14);
    expect(item.progress?.estimateSource).toBe("history");

    const researchNode = item.progress?.tree[0]!;
    expect(researchNode.title).toBe("Research");
    expect(researchNode.estimatedCalls).toBeUndefined(); // no history for Research

    const implNode = item.progress?.tree[1]!;
    expect(implNode.title).toBe("Implement");
    expect(implNode.estimatedRounds).toBe(5);
    expect(implNode.estimatedCalls).toBe(14);
    expect(implNode.estimateSource).toBe("history");
    expect(implNode.toolCalls).toBe(10);
  });

  test("workflows.runs exposes parentRun as a related run ref on child runs", () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const parentId = RunId.parse("run-aaaaaa");
    const childId = RunId.parse("run-bbbbbb");
    journal.append(RunRequested.name, {
      run: childId,
      file: "/workspace/child.ts",
      args: {},
      label: "Child run",
      parent: { run: parentId, step: "execute" },
    });
    journal.append(RunStarted.name, {
      run: childId,
      file: "/workspace/child.ts",
      args: {},
      label: "Child run",
    });
    const reqId = RequestId.parse("req-abc123");
    journal.append(RequestCreated.name, {
      id: reqId,
      to: { kind: "owner" },
      from: { kind: "client", id: `run:${childId}` },
      question: "deploy.confirm",
      input: { kind: "text", title: "Approve child?" },
    });
    journal.append(StepStarted.name, {
      run: childId,
      key: "label:confirm",
      attempt: 1,
      action: "request.ask",
      input: {},
      inputHash: "h-child",
      operationId: "op-child",
      wait: { kind: "request", requestId: reqId, wakeAt: 1_700_000_500_000 },
    });
    const surface = createWorkflowSurface({ store, journal: () => journal });
    const at: ReadSnapshot = { seq: journal.rows.length, at: 1_700_000_010_000, journal };
    const snap = surface.runsSource.snapshot("default", at);
    expect(snap.rows).toHaveLength(1);
    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const safe = surface.runsSource.visible(ownerAuth, snap.rows[0]!)!;
    expect(safe.parentRun).toBe(parentId);
    const runsSlice = surface.slices.find((s) => s.id === "workflows.runs")!;
    const item = runsSlice.project(safe, {
      auth: ownerAuth,
      scope: { kind: "global" },
      audience: "owner",
      now: 1_700_000_010_000,
    })!;
    expect(() => ItemSchema.parse(item)).not.toThrow();
    expect(item.related).toContainEqual({ kind: "request", id: reqId });
    expect(item.related).toContainEqual({ kind: "run", id: parentId });
  });

});
