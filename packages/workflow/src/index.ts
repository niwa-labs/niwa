/**
 * The workflow module: durable scripts of steps, executed natively by `WorkflowRunner` with
 * hybrid process parking and `Amend`-style live revisions.
 *
 * - `workflow.register`, `workflow.list`, `workflow.get` — registered workflows (`wf-…`) with
 *   content-addressed source closures; each registered workflow is exposed as `flow.<id>`;
 * - `workflow.start` — start a run (`run-…`) of a registered workflow or an unregistered script;
 * - `workflow.revise` — validate a new script/version, supersede the run with a new run
 *   (`resumedFrom`), import reusable settled steps, adopt live sessions (`session.handoff`), open
 *   questions, and running child flows, and clean up un-adopted orphans on first park or finish;
 * - `workflow.resume` — answer a paused run (`choice: retry | skip | cancel | recheck`), continue
 *   an unedited run, or trigger `Amend` when the script closure changed or `from` is provided;
 * - `workflow.pause`, `workflow.continue`, `workflow.extend` — durable manual pauses, write holds,
 *   and deadline extensions;
 * - `workflow.stop`, `workflow.cancel` — stop a branch/scope/step prefix or cancel a run tree;
 * - `workflow.wait`, `workflow.inspect`, `workflow.runs`, `workflow.stats` — read models backed by
 *   `RunStore`;
 * - `workflow.check`, `workflow.guide` — static TypeScript checking and generated script typings;
 * - `workflow.install`, `workflow.uninstall`, `workflow.installation.list`, `workflow.installation.get`
 *   — record-triggered workflow installations (`sub-…`).
 */

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { z } from "zod";

import {
  AccessGranted,
  CORE_TYPES,
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  DeniedError,
  EntityDescription,
  HOST_KEY_FILE,
  IdIndex,
  OWNER_TOKEN_FILE,
  RecordRefused,
  ValidationError,
  action,
  actionName,
  callerOf,
  decodeCursor,
  encodeCursor,
  fillRule,
  grant,
  hashCursorFilter,
  isRuleTemplate,
  keyUnder,
  narrow,
  principalOf,
  record,
  recordId,
  rule,
  ruleText,
  runIdOfPrincipal,
  seq,
  specsOf,
  stableJson,
  toJsonSchema,
} from "@niwa-labs/core";
import type {
  Action,
  ActionContext,
  ActionTarget,
  Caller,
  Grant,
  Handler,
  IssuedId,
  JournalReader,
  JsonSchema,
  OperationId,
  Principal,
  RecordType,
  RuleSpec,
  Seq,
  StoredRecord,
} from "@niwa-labs/core";
import { BUILTIN_WORKFLOW, PENDING_EXTERNAL, PendingExternalAnswerSchema, SCRIPT_PACKAGE, SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import type { ServiceContext, Subscriber } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";
import { ALWAYS_CLOSED, SandboxUnavailable, realPlace, requireBox } from "@niwa-labs/sandbox";
import type { BoxSandboxName, Sandbox } from "@niwa-labs/sandbox";
import { scriptOn } from "@niwa-labs/script";
import { SessionEventObserved } from "@niwa-labs/sessions/records";

import {
  workflowBuiltinPromote,
  workflowBuiltinTrial,
  workflowCancel,
  workflowCheck,
  workflowContinue,
  workflowExtend,
  workflowGet,
  workflowGuide,
  workflowInspect,
  workflowInstall,
  workflowInstallationGet,
  workflowInstallationList,
  workflowList,
  workflowPause,
  workflowRegister,
  workflowResume,
  workflowRevise,
  workflowRuns,
  workflowStart,
  workflowStop,
  workflowUninstall,
  workflowWait,
} from "./actions.ts";
import { sessionAgent } from "./agent.ts";
import type { HarnessLaunch } from "./agent.ts";
import { catalogueFor, catalogueWith } from "./catalogue.ts";
import { checkUserScriptSecurity, isUse, scriptChecker, scriptPhases, scriptReads, scriptUses, useName, withDeclaration } from "./check.ts";
import type { CheckError, CheckReport, UserScriptPolicy } from "./check.ts";
import {
  WORKFLOW_MIGRATIONS,
  WorkflowDb,
  workflowBranchesTable,
  workflowInstallationsTable,
  workflowRunsTable,
  workflowStepsTable,
  workflowVersionsTable,
  workflowWaitsTable,
} from "./db.ts";
import { describer } from "./describe-cache.ts";
import { emittedTypesOf } from "./describe.ts";
import type { Described } from "./describe.ts";
import { guideFor } from "./guide.ts";
import { formatRevisionReport, inspectRun } from "./inspect.ts";
import { packageRoots } from "./installation.ts";
import { SCRIPT_TYPES, WorkflowPhases, agentActionName } from "./language.ts";
import { hashScriptClosure } from "./closure.ts";
import {
  Builtin,
  BuiltinPromoted,
  BuiltinTrial,
  BuiltinsWanted,
  ContractHash,
  InstallationId,
  Issue,
  JsonSchemaValue,
  PhaseEntered,
  PhaseLeft,
  RunContinued,
  RunDeadlineExtended,
  RunFinished,
  RunHoldRequested,
  RunId,
  RunLog,
  RunOutcome,
  RunPauseRequested,
  RunPaused,
  RunRequested,
  RunStarted,
  RunSuperseded,
  ScriptRecord,
  StepOutcomeSchema,
  StepPhase,
  StepResolved,
  StepResource,
  StepReused,
  StepSettled,
  StepStarted,
  StepWaitSpec,
  StepsStopped,
  Subscription,
  SubscriptionInstalled,
  SubscriptionUninstalled,
  TrialVersion,
  WORKFLOW_TYPES,
  WantedBuiltin,
  WorkflowId,
  WorkflowRechecked,
  WorkflowRegistered,
  WorkflowVersion,
} from "./records.ts";
import type { EmittedRecord, FlowCall } from "./records.ts";
import { builtinOf, builtinOfferOf, declaredBy, dependentsOf, flowActionName, readersOf, versionOf, workflowIdsOf, workflowsOf } from "./registry.ts";
import type { RegisteredWorkflow } from "./registry.ts";
import { fromMatchesKey } from "./revise.ts";
import type { RevisionReport } from "./revise.ts";
import { RunStore, runStoreOf } from "./run-store.ts";
import type { RunRecordState } from "./run-store.ts";
import { DEFAULT_PARK_AFTER_MS } from "./runner.ts";
import type { ScriptBox } from "./runner.ts";
import { StatsFold, workflowStats } from "./stats.ts";
import {
  activeHold,
  activeManualPause,
  deadlineOf,
  deadlineReached,
  parentRunOf,
  runEntry,
  runExists,
  runIds,
  statusOf,
} from "./status.ts";
import type { PendingOperations, RunState as RunStateName, RunStatus } from "./status.ts";
import { linkOfferedPackages, offeredPackageOf, storeVersion, storedEntry, storedVersion, workflowsDir } from "./store.ts";
import type { OfferedPackage } from "./store.ts";
import { installationIdsOf, installationsOf, profileOf, profileRulesOf, standing } from "./subscriptions.ts";
import type { Installation } from "./subscriptions.ts";
import {
  createWorkflowSurface,
  isOwnerOrStarter,
  workflowRequestDecisionKey,
  workflowRunDecisionKey,
  workflowUiModule,
} from "./surface.ts";
import { WorkflowRunner } from "./workflow-runner.ts";

/** Host-level sandboxing policy for workflow script processes. */
export type WorkflowBoxPolicy = boolean | "user-only";

/** What the module is given. */
export interface WorkflowOptions {
  /** The action every agent call goes to. Default: `session.start.<harness>`. A test points it at a stub. */
  agentAction?: Action<any, any>;
  /** The actions agent calls go to, by harness name; `agentAction` serves the harnesses not listed. */
  agents?: Record<string, Action<any, any>>;
  /**
   * The harnesses a script may name (`session.start.<harness>`).
   */
  harnesses?: ReadonlyArray<string | ({ readonly id: string } & HarnessLaunch)>;
  /** The directory relative script paths are resolved against. */
  root?: string;
  /** The record types a script may `emit`: only the script's own, `wf.<name>.*`. */
  emits?: readonly RecordType<any>[];
  /** The record types a script may start on (`on`). */
  triggers?: ReadonlyArray<RecordType<any> | string>;
  /**
   * Run workflow script processes in an empty sandbox:
   * - `false` (default): unboxed unless the caller passes `box: true`;
   * - `true`: sandbox all workflows (non-builtin workflows cannot opt out with `box: false`);
   * - `"user-only"`: built-in plugin workflows may run unboxed; all non-builtin (user/agent-authored)
   *   workflows must run strictly boxed and fail closed when no sandbox adapter is available.
   */
  box?: WorkflowBoxPolicy;
  /**
   * Static security policy for non-builtin (user-authored) workflow scripts.
   * Defaults to `"strict"` when `box === "user-only"`, otherwise `"standard"`.
   */
  userScriptPolicy?: UserScriptPolicy;
  /** The sandbox adapter of a box. Default: `srt`. */
  sandbox?: BoxSandboxName | Sandbox;
  /** Additional host paths always closed to boxed workflow script processes (in addition to host keys and `ALWAYS_CLOSED`). */
  closed?: readonly string[];
  /**
   * How long (in milliseconds) a waiting `child.ts` process stays warm in memory before cold-parking
   * to 0 MB RAM. Default: `15_000`.
   */
  parkAfterMs?: number;
  /**
   * Whether to auto-register the built-in `scheduled-prompt` workflow when `timers`, `kv`, and
   * `sessions` are loaded. Default: `true`.
   */
  scheduledPrompts?: boolean;
}

/** Where a run came from: the workflow and version it runs, the installation that started it. */
interface RunOrigin {
  workflow?: WorkflowId;
  version?: WorkflowVersion;
  installation?: InstallationId;
  directory?: string;
  parent?: { run: string; step: string };
  concurrency?: number;
  limits?: { depth?: number; deadline?: number };
  allow?: { rules: string[]; version: string };
}

/** A run's static facts read from `RunStore`. */
interface RunFacts extends RunOrigin {
  file: string;
  args: unknown;
  label?: string;
  contract?: ContractHash;
  hash?: string;
  box?: boolean;
}

interface RunRequestCtx {
  readonly caller: Caller;
  readonly operationId: OperationId;
  emit<T>(type: RecordType<T>, data: T): Promise<StoredRecord>;
  stepCall<I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>): Promise<O>;
}

const BuiltinSynced = z.object({ workflow: z.string(), installation: z.string().optional() });
const BuiltinRetireInput = z.object({ keep: z.array(Builtin) });
const BuiltinRetired = z.object({ uninstalled: z.array(z.string()) });

/** How long `workflow.wait` waits when it is not told, in milliseconds. */
const DEFAULT_WAIT_MS = 60_000;

/** The built-in workflow that runs freeform scheduled prompts on `timer.fired`. */
const SCHEDULED_PROMPT_SCRIPT = fileURLToPath(new URL("./builtins/scheduled-prompt.ts", import.meta.url));

/** Actions required on the host before auto-offering the built-in `scheduled-prompt` workflow. */
const SCHEDULED_PROMPT_ACTIONS = [
  "kv.get",
  "kv.set",
  "session.start",
  "session.resume",
  "session.turn-send",
  "session.turn-wait",
  "session.end",
] as const;

/** The plugin of the module. */
export function workflow(opts: WorkflowOptions = {}) {
  const harnessActions = new Map<string, Action<any, any>>();
  for (const harness of opts.harnesses ?? []) {
    const { id, ...launch } = typeof harness === "string" ? { id: harness } : harness;
    harnessActions.set(id, sessionAgent(id, launch));
  }
  const actionFor = (harness: string | undefined): Action<any, any> | undefined => {
    if (harness === undefined) return opts.agentAction;
    return opts.agents?.[harness] ?? harnessActions.get(harness) ?? opts.agentAction;
  };
  const actionNameOf = (harness: string | undefined): string =>
    String(actionFor(harness)?.name ?? agentActionName(harness));

  const checkScript = scriptChecker();

  const emits = new Map<string, RecordType<any>>();
  for (const type of opts.emits ?? []) {
    if (!type.name.startsWith(SCRIPT_TYPES)) {
      throw new TypeError(`workflow({ emits }): a script may emit only "${SCRIPT_TYPES}<name>.*" types, not "${type.name}"`);
    }
    emits.set(type.name, type);
  }

  return plugin(
    "workflow",
    (api) => {
      let hostClock: ServiceContext | undefined;
      const clockNow = (): number => hostClock?.now() ?? Date.now();
      const store = new RunStore();
      api.db.migrate(WORKFLOW_MIGRATIONS);
      const wfDb = new WorkflowDb(api.db);

      const registeredWorkflows = (): RegisteredWorkflow[] => {
        if (!wfDb.open) return workflowsOf(journal());
        const rows = wfDb.listRegisteredWorkflows();
        if (rows.length > 0) return rows;
        const fromJournal = workflowsOf(journal());
        return fromJournal;
      };

      const allInstallations = (): Installation[] => {
        if (!wfDb.open) return installationsOf(journal());
        const rows = wfDb.listInstallations();
        if (rows.length > 0) return rows;
        return installationsOf(journal());
      };

      const standingInstallations = (): Installation[] => {
        if (!wfDb.open) return standing(journal());
        const rows = wfDb.listStandingInstallations();
        if (rows.length > 0) return rows;
        return standing(journal());
      };

      const surface = createWorkflowSurface({
        store,
        db: wfDb,
        journal: () => api.journal?.(),
      });
      api.offer(SURFACE_SOURCE, surface.runsSource);
      api.offer(SURFACE_SOURCE, surface.waitsSource);
      for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
      api.offer(UI_MODULE, surface.uiModule);
      api.declare(...WORKFLOW_TYPES, ...emits.values());

      const triggers = new Map<string, RecordType<any>>();
      for (const entry of opts.triggers ?? []) {
        const type = typeof entry === "string" ? (emits.get(entry) ?? api.recordType(entry)) : entry;
        if (type !== undefined) triggers.set(type.name, type);
        else if (typeof entry === "string" && !entry.startsWith(SCRIPT_TYPES)) {
          throw new TypeError(
            `workflow({ triggers }): "${entry}" is not a record type of a plugin installed before workflow: install the plugin that declares it first`,
          );
        }
      }
      const timerFired = api.recordType("timer.fired");
      if (
        opts.scheduledPrompts !== false &&
        timerFired !== undefined &&
        SCHEDULED_PROMPT_ACTIONS.every((name) => api.actionMeta(name) !== undefined)
      ) {
        api.offer(BUILTIN_WORKFLOW, {
          name: "scheduled-prompt",
          file: SCHEDULED_PROMPT_SCRIPT,
          description: "Run scheduled agent prompts triggered by dynamic timers",
          triggers: [timerFired],
        });
      }
      for (const { plugin: by, value } of api.offers(BUILTIN_WORKFLOW)) {
        for (const entry of value.triggers ?? []) {
          const type = typeof entry === "string" ? api.recordType(entry) : entry;
          if (type === undefined) {
            throw new TypeError(
              `the built-in workflow "${value.name}" of "${by}" starts on "${String(entry)}", a record type no plugin installed before workflow declares`,
            );
          }
          if (!type.name.startsWith(SCRIPT_TYPES)) triggers.set(type.name, type);
        }
      }
      if (timerFired !== undefined && !triggers.has(timerFired.name)) {
        triggers.set(timerFired.name, timerFired);
      }

      let offered: { packages: OfferedPackage[]; roots: string[]; refused: string[] } | undefined;
      const scriptPackages = (): { packages: OfferedPackage[]; roots: string[]; refused: string[] } => {
        if (offered !== undefined) return offered;
        const packages: OfferedPackage[] = [];
        const refused: string[] = [];
        for (const { plugin: by, value } of api.offers(SCRIPT_PACKAGE)) {
          const found = offeredPackageOf(value.name, value.root);
          const known = typeof found === "string" ? undefined : packages.find((one) => one.name === found.name);
          if (typeof found === "string") refused.push(`the package "${by}" offers scripts is not given to them: ${found}`);
          else if (known !== undefined && known.root !== found.root) refused.push(`${found.name} is offered to scripts from ${known.root}, so not from ${found.root}`);
          else if (known === undefined) packages.push(found);
        }
        offered = { packages, roots: packages.flatMap((one) => packageRoots(one.root)), refused };
        return offered;
      };

      const triggerSchemas = [...new Map([...emits, ...triggers]).values()].map((type) => ({
        name: type.name,
        schema: toJsonSchema(type.schema, "input"),
      }));

      const triggersNow = (): Array<{ name: string; schema: JsonSchema }> => {
        const known = new Map<string, { name: string; schema: JsonSchema }>(triggerSchemas.map((entry) => [entry.name, entry]));
        if (api.journal?.() === undefined) return [...known.values()];
        for (const registered of registeredWorkflows()) {
          for (const declared of registered.latest.emits ?? []) {
            if (!known.has(declared.type)) known.set(declared.type, { name: declared.type, schema: declared.schema });
          }
        }
        return [...known.values()];
      };

      const recordVersion = (name: string): number | undefined => (emits.get(name) ?? api.recordType(name))?.version;

      const recordSchema = (name: string): JsonSchema | undefined => {
        const type = emits.get(name) ?? api.recordType(name);
        return type === undefined ? undefined : toJsonSchema(type.schema, "output");
      };

      for (const harnessAction of harnessActions.values()) api.action(harnessAction);

      type WorkflowOrigin = "builtin" | "user";
      const boxPolicy: WorkflowBoxPolicy = opts.box ?? false;
      const userScriptPolicy: UserScriptPolicy = opts.userScriptPolicy ?? (boxPolicy === "user-only" ? "strict" : "standard");
      const strictUserScripts = userScriptPolicy === "strict";
      const configuredSandbox: BoxSandboxName | Sandbox = opts.sandbox ?? "srt";
      const configuredSandboxName = typeof configuredSandbox === "string" ? configuredSandbox : configuredSandbox.name;

      /** Whether host policy mandates sandboxing for `origin`. */
      const requiresBox = (origin: WorkflowOrigin): boolean =>
        boxPolicy === true || (boxPolicy === "user-only" && origin === "user");

      /** Default boxing for `origin` when a caller omits `box`. */
      const defaultBoxFor = (origin: WorkflowOrigin): boolean => requiresBox(origin);

      /** Whether `describe` (top-level module loading) must execute boxed for `origin`. */
      const describeRequiresBox = (origin: WorkflowOrigin, runBoxed: boolean): boolean =>
        runBoxed || requiresBox(origin) || (origin === "user" && strictUserScripts);

      const boxFor = (boxed: boolean | undefined): ScriptBox | undefined =>
        boxed === true
          ? {
              sandbox: configuredSandbox,
              closed: [
                ...new Set([
                  ...ALWAYS_CLOSED.map((path) => realPlace(path)),
                  join(api.home(), OWNER_TOKEN_FILE),
                  join(api.home(), HOST_KEY_FILE),
                  ...(opts.closed ?? []).map((path) => realPlace(path)),
                ]),
              ],
              read: [workflowsDir(api.home()), ...scriptPackages().roots],
            }
          : undefined;

      /** Verify that the configured sandbox adapter is available; fail closed with `sandbox-required`. */
      const ensureBoxAvailable = async (context: string): Promise<void> => {
        try {
          await requireBox({ sandbox: configuredSandbox, spec: { cwd: process.cwd() } });
        } catch (error) {
          if (error instanceof SandboxUnavailable) {
            throw new RunRefusal(
              "sandbox-required",
              `${context} requires sandbox "${configuredSandboxName}", which is not available on this host: ${error.message}`,
            );
          }
          throw error;
        }
      };

      /** Resolve caller-requested box flag against server-side origin policy (rejecting disallowed `box: false`). */
      const resolveBoxFlag = (asked: boolean | undefined, origin: WorkflowOrigin, context: string): boolean => {
        if (asked === false && requiresBox(origin)) {
          throw new RunRefusal(
            "sandbox-required",
            `${context} must run inside a sandbox under host policy box=${JSON.stringify(boxPolicy)}; box: false is not allowed`,
          );
        }
        return asked ?? defaultBoxFor(origin);
      };

      /** Determine server-side workflow origin strictly from journal records and stored built-in copies. */
      const originOfWorkflow = (workflowId: WorkflowId | undefined, version?: WorkflowVersion, file?: string): WorkflowOrigin => {
        if (workflowId === undefined) return "user";
        const wf = workflowsOf(journal()).find((one) => one.id === workflowId);
        if (wf?.builtin === undefined) return "user";
        if (version !== undefined) {
          if (!wf.versions.some((v) => v.version === version)) return "user";
          if (file !== undefined && storedEntry(api.home(), workflowId, version) !== file) return "user";
        } else if (file !== undefined) {
          return "user";
        }
        return "builtin";
      };

      const originOfInstallation = (installation: Installation): WorkflowOrigin => {
        if (installation.workflow !== undefined) {
          return originOfWorkflow(installation.workflow, installation.version, installation.file);
        }
        return installation.builtin !== undefined ? "builtin" : "user";
      };

      const originOfRun = (req: { workflow?: WorkflowId; version?: WorkflowVersion; installation?: InstallationId; file: string }): WorkflowOrigin => {
        if (req.workflow !== undefined) {
          return originOfWorkflow(req.workflow, req.version, req.file);
        }
        if (req.installation !== undefined) {
          const inst = installationsOf(journal()).find((one) => one.id === req.installation);
          if (inst !== undefined) return originOfInstallation(inst);
        }
        return "user";
      };

      const effectiveRunBox = (req: { box?: boolean; workflow?: WorkflowId; version?: WorkflowVersion; installation?: InstallationId; file: string }): boolean =>
        req.box === true || requiresBox(originOfRun(req));

      const requireRunBox = async (req: RunRecordState["requested"]): Promise<ScriptBox | undefined> => {
        if (!effectiveRunBox(req)) return undefined;
        await ensureBoxAvailable(`workflow run ${req.run}`);
        return boxFor(true);
      };

      const checkRunPolicy = async (
        req: RunRecordState["requested"],
        source: { file: string; text: string },
      ): Promise<string | undefined> => {
        if (!strictUserScripts || originOfRun(req) === "builtin") return undefined;
        const issues = await checkUserScriptSecurity(source);
        if (issues.length === 0) return undefined;
        return `security: ${issues.map((e) => `${e.file}:${String(e.line)}:${String(e.column)} ${e.message}`).join("; ")}`;
      };

      const describe = describer({
        known: (version, boxed) => {
          if (api.journal?.() === undefined) return undefined;
          const reader = journal();
          const registered = workflowsOf(reader).find((wf) => wf.versions.some((v) => v.version === version));
          if (registered === undefined) return undefined;
          const expectedBox = defaultBoxFor(registered.builtin !== undefined ? "builtin" : "user");
          if (boxed !== expectedBox) return undefined;
          return wfDb.declaredByVersion(version) ?? declaredBy(reader, version);
        },
      });

      const emitTypesOf = (described: Described | undefined): Map<string, RecordType<unknown>> =>
        new Map(
          described === undefined
            ? []
            : emittedTypesOf({ described }).map(({ record: name, type, schema }) => [
                name,
                emits.get(type) ?? record(type, z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0])),
              ]),
        );

      const checkedWith = async (
        callFn: <I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>) => Promise<O>,
        caller: Caller,
        source: { file: string; text: string },
        boxed: boolean,
        options: { includeInternal?: boolean; origin?: WorkflowOrigin } = {},
      ): Promise<CheckReport> => {
        const origin: WorkflowOrigin = options.origin ?? (options.includeInternal ? "builtin" : "user");
        const policy: UserScriptPolicy = origin === "builtin" ? "standard" : userScriptPolicy;
        const text = await checkScript(source, {
          ...(await catalogueWith(callFn, api.rights(caller), options)),
          triggers: triggersNow(),
          records: recordSchema,
          versions: recordVersion,
          userScriptPolicy: policy,
        });
        if (!text.readable) {
          // Purely static refusal: never load or execute disallowed/unreadable scripts in `describe`.
          return withDeclaration(text, describe, undefined);
        }
        const describeBoxed = describeRequiresBox(origin, boxed);
        if (describeBoxed) {
          await ensureBoxAvailable("workflow script inspection");
        }
        return withDeclaration(text, describe, boxFor(describeBoxed));
      };

      const checked = (
        ctx: ActionContext,
        source: { file: string; text: string },
        boxed: boolean,
        options: { includeInternal?: boolean; origin?: WorkflowOrigin } = {},
      ): Promise<CheckReport> => checkedWith((target, input) => ctx.step(target, input), ctx.caller, source, boxed, options);

      const journal = (): JournalReader => {
        const reader = api.journal?.();
        if (reader === undefined) throw new Error("the journal is not open yet");
        return reader;
      };

      const syncedStore = (): RunStore => {
        store.catchUp(journal());
        return store;
      };

      api.summarize(() => {
        const reader = journal();
        const folded = syncedStore();
        const counts: Record<RunStateName, number> = { running: 0, paused: 0, finished: 0 };
        for (const run of folded.ids()) counts[statusOf(reader, run, folded).state] += 1;
        return counts;
      });

      const settled = (status: RunStatus, includeManual: boolean) =>
        status.state === "finished" ||
        (status.state === "paused" &&
          (includeManual ||
            status.manualPause === undefined ||
            (status.choices !== undefined && !status.choices.includes("extend"))));

      /** The run as it is once it finishes or pauses, or as it is when the time is over. */
      const settle = async (
        run: string,
        timeoutMs: number = DEFAULT_WAIT_MS,
        includeManual = true,
        includeResult = true,
      ): Promise<RunStatus> => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const status = statusOf(journal(), run, syncedStore(), { includeResult });
          const left = deadline - Date.now();
          if (settled(status, includeManual) || left <= 0) return status;
          await api.untilCommit(left);
        }
      };

      const showing = async (status: RunStatus, ctx: ActionContext): Promise<RunStatus> => {
        if (status.hold === undefined) return status;
        const offeredExt = api.offers(PENDING_EXTERNAL);
        if (offeredExt.length === 0) return status;
        const pending: PendingOperations[] = [];
        for (const { plugin: by, value } of offeredExt) {
          const listed = await ctx.step.outcome(actionName(value.list), {});
          const answer = listed.status === "completed" ? PendingExternalAnswerSchema.safeParse(listed.value) : undefined;
          if (answer?.success === true) {
            if (answer.data.items.length > 0) pending.push({ plugin: String(by), label: value.label, items: answer.data.items });
            continue;
          }
          const why = listed.status === "completed" ? "it did not answer `{ items }`" : listed.status === "failed" ? listed.error : listed.status === "denied" ? listed.reason : listed.status;
          pending.push({ plugin: String(by), label: value.label, items: [], unavailable: `${value.list}: ${why}` });
        }
        return pending.length === 0 ? status : { ...status, hold: { ...status.hold, pending } };
      };

      const runIndex = new IdIndex("run", () => runsIssuedOf(journal()));
      const workflowIndex = new IdIndex("workflow", () => workflowIdsOf(journal()));
      const installationIndex = new IdIndex("subscription", () => installationIdsOf(journal()));

      const runOf = (text: string, caller: Caller): RunId => {
        const reader = journal();
        const mine = runIndex.resolve(text, (run) => isOwnerOrStarter(caller, ownerOfRun(reader, run)));
        return mine ?? runIndex.require(text, (run) => run === text);
      };

      const workflowOf = (text: string): RegisteredWorkflow => {
        const id = workflowIndex.require(text);
        const found = registeredWorkflows().find((one) => one.id === id);
        if (found === undefined) throw new RunRefusal("unknown-workflow", `no workflow "${text}"`);
        return found;
      };

      const storedOf = (id: WorkflowId, version: WorkflowVersion): string => {
        const stored = storedVersion(api.home(), id, version);
        if (stored === undefined) throw new RunRefusal("not-stored", `niwa holds no code of the version ${version} of ${id}: register it again`);
        if ("problem" in stored) throw new RunRefusal("not-the-version", stored.problem);
        return stored.entry;
      };

      const factsOfRun = (run: string): RunFacts | undefined => {
        const state = syncedStore().get(run);
        return state === undefined ? undefined : factsFromState(state);
      };

      const known = (run: string): RunFacts => {
        const facts = factsOfRun(run);
        if (facts === undefined) throw new Error(`unknown run "${run}"`);
        return facts;
      };

      const trialRun = (caller: Caller): { run: RunId; plugin: string } => {
        if (caller.kind !== "client" || caller.principal?.kind !== "run") throw new DeniedError("only a designated built-in suite may manage a trial");
        const run = RunId.parse(runIdOfPrincipal(caller.principal.id));
        const facts = factsOfRun(run);
        const builtin = workflowsOf(journal()).find((one) => one.id === facts?.workflow)?.builtin;
        if (
          builtin !== undefined &&
          facts?.workflow !== undefined &&
          facts.version !== undefined &&
          api.offers(BUILTIN_WORKFLOW).some(({ plugin: p, value }) => p === builtin.plugin && value.name === builtin.name && value.suite === true)
        ) {
          const archived = storedVersion(api.home(), facts.workflow, facts.version);
          if (archived !== undefined && !("problem" in archived) && archived.entry === facts.file) return { run, plugin: builtin.plugin };
        }
        throw new DeniedError("only a designated built-in suite may manage a trial");
      };

      const trialOf = (run: string) => {
        const row = journal().find({ type: BuiltinTrial.name, field: "run", equals: run }).at(-1);
        return row === undefined ? undefined : BuiltinTrial.schema.parse(row.data);
      };

      const inheritedTrial = (caller: Caller | undefined) => {
        if (caller?.kind !== "client" || caller.principal?.kind !== "run") return undefined;
        const seen = new Set<string>();
        for (let run: string | undefined = runIdOfPrincipal(caller.principal.id); run !== undefined && !seen.has(run); run = parentRunOf(journal(), run)) {
          seen.add(run);
          const trial = trialOf(run);
          if (trial === undefined) continue;
          try {
            trialRun({ ...caller, principal: principalOf("run", run) });
            return trial;
          } catch (error) {
            if (!(error instanceof DeniedError)) throw error;
          }
        }
        return undefined;
      };

      const registeredTarget = (registered: RegisteredWorkflow, version?: WorkflowVersion, caller?: Caller): { file: string } & RunOrigin => {
        const trial = registered.builtin === undefined ? undefined : inheritedTrial(caller);
        const pinned = trial?.entries.find((one) => one.workflow === registered.id)?.version;
        if (pinned !== undefined && version !== undefined && version !== pinned) {
          throw new RunRefusal("trial-version", `the suite trial for ${registered.id} pins ${pinned}, not ${version}`);
        }
        const selected = version ?? pinned;
        const target = selected === undefined ? registered.latest : registered.versions.find((one) => one.version === selected);
        if (target === undefined) throw new RunRefusal("unknown-version", `the workflow ${registered.id} has no version ${selected}`);
        if ((target.candidate === true || target.superseded === true) && pinned !== target.version) {
          throw new RunRefusal("candidate", `the version ${target.version} of ${registered.id} is an unaccepted candidate: only its designated suite trial may start it`);
        }
        if (target.broken !== undefined) throw new RunRefusal("workflow-broken", `the version ${target.version} of ${registered.id} is broken, it does not start: ${target.broken}`);
        return { file: storedOf(registered.id, target.version), workflow: registered.id, version: target.version };
      };

      const grantOfRun = async (asker: Caller, text: string | undefined, file: string, args: unknown, allow?: readonly string[]): Promise<Grant | undefined> => {
        const uses = text === undefined ? undefined : await scriptUses({ file, text });
        const masks = uses !== undefined && "masks" in uses ? filledUses(uses.masks.map((use) => use.mask), args) : undefined;
        if (masks === undefined && api.rights(asker) === "unlimited" && allow === undefined) return undefined;
        const narrowed = masks === undefined && api.rights(asker) === "unlimited" ? { rules: grant(allow ?? []) } : api.narrow(asker, masks ?? []);
        if ("refused" in narrowed) throw new UsesRefused(narrowed.refused.map((text) => text.replace(/^call:/, "")));
        if (allow === undefined) return grant([...specsOf(narrowed.rules), `emit:${SCRIPT_TYPES}*`]);
        const within = narrow(narrowed.rules, allow, { irreversible: (name) => api.effectOf(name) === "irreversible" });
        if ("refused" in within) {
          throw new RunRefusal("allow-wider", `allow only narrows the run: ${within.refused.map((text) => text.replace(/^call:/, "")).join(", ")} ${within.refused.length === 1 ? "is" : "are"} not the run's`);
        }
        return grant([...specsOf(within.rules), `emit:${SCRIPT_TYPES}*`]);
      };

      // Serialize control changes per run.
      const controls = new Map<string, Promise<unknown>>();
      const changeControl = async <T>(run: string, change: () => Promise<T>): Promise<T> => {
        const next = (controls.get(run) ?? Promise.resolve()).then(change, change);
        controls.set(run, next);
        try {
          return await next;
        } finally {
          if (controls.get(run) === next) controls.delete(run);
        }
      };

      const emitSynced = async <T>(
        type: RecordType<T>,
        data: T,
        opts?: { ctx?: Pick<ActionContext, "emit" | "db">; id?: ReturnType<typeof recordId> },
      ): Promise<StoredRecord> => {
        const emitOpts = opts?.id === undefined ? undefined : { id: opts.id };
        if (wfDb.open) {
          const dbHandle = opts?.ctx !== undefined ? opts.ctx.db : api.db;
          return dbHandle.transaction((tx) => {
            const rec = emitOpts === undefined ? tx.emit(type, data) : tx.emit(type, data, emitOpts);
            runner.markSynced(rec.id);
            wfDb.syncRecord(tx.client, rec);
            return rec;
          });
        }
        if (opts?.ctx !== undefined) {
          return opts.ctx.emit(type, data);
        }
        return emitOpts === undefined ? api.emit(type, data) : api.emit(type, data, emitOpts);
      };

      const deadlineTimers = new Map<string, () => void>();

      const watchDeadline = (run: string): void => {
        deadlineTimers.get(run)?.();
        deadlineTimers.delete(run);
        const at = deadlineOf(journal(), run);
        const clock = hostClock;
        if (at === undefined || clock === undefined) return;
        const stop = clock.schedule(at, () =>
          changeControl(run, async () => {
            deadlineTimers.delete(run);
            if (statusOf(journal(), run, syncedStore()).state === "finished" || deadlineOf(journal(), run) !== at) return;
            await emitSynced(RunPauseRequested, { run: RunId.parse(run), kind: "deadline", deadline: at });
          }),
        );
        deadlineTimers.set(run, stop);
      };

      const clearDeadlineTimer = (run: string): void => {
        deadlineTimers.get(run)?.();
        deadlineTimers.delete(run);
      };

      /** Cancel a run and its entire descendant tree. */
      async function cancelTree(run: RunId, emitCtx?: Pick<ActionContext, "emit" | "db">): Promise<void> {
        const folded = syncedStore();
        const latest = folded.followSuperseded(run);
        const emit = <T>(type: RecordType<T>, data: T) =>
          emitSynced(type, data, emitCtx === undefined ? undefined : { ctx: emitCtx });

        if (statusOf(journal(), latest, syncedStore()).state !== "finished") {
          await changeControl(latest, async () => {
            if (statusOf(journal(), latest, syncedStore()).state === "finished") return;
            await emit(RunFinished, { run: latest, outcome: { status: "cancelled" } });
            const pause = activeManualPause(journal(), latest);
            if (pause !== undefined) await emit(RunContinued, { run: latest, pause: String(pause.id) });
          });
          clearDeadlineTimer(latest);
          await runner.quiesceRun(latest);
          await runner.closeRunResources(latest, `the run ${latest} that started it was cancelled`);
        }
        for (const child of syncedStore().childrenOf(latest)) {
          await cancelTree(child, emitCtx);
        }
      }

      /** Core run creation shared by `workflow.start`, `flow.<id>`, and `WorkflowRunner.startChildFlow`. */
      async function requestRun(
        rctx: RunRequestCtx,
        input: { file: string; args: unknown; label?: string; box?: boolean } & RunOrigin,
      ): Promise<RunId> {
        const file = input.file;
        const parentFacts = input.parent === undefined ? undefined : factsOfRun(input.parent.run);
        const limits = input.limits ?? parentFacts?.limits;
        const deadline = earliest(
          limits?.deadline === undefined ? undefined : clockNow() + limits.deadline,
          input.parent === undefined ? undefined : deadlineOf(journal(), input.parent.run),
        );
        if (input.parent !== undefined && limits?.depth !== undefined) {
          const depth = depthOf(syncedStore(), input.parent.run) + 2;
          if (depth > limits.depth) {
            throw new RunRefusal("too-deep", `the run would be ${String(depth)} deep in its tree, and its limits allow ${String(limits.depth)}`);
          }
        }
        const concurrency = input.concurrency ?? parentFacts?.concurrency;
        const run = runIndex.issue(rctx.operationId);
        // If this operation already requested `run` (idempotent retry), return it without duplicating.
        if (syncedStore().has(run)) return run;

        const script = hashScriptClosure(file);
        const origin = originOfWorkflow(input.workflow, input.version, file);
        const boxed = resolveBoxFlag(input.box, origin, origin === "user" ? "user workflow run" : "workflow run");
        let accepted: unknown = input.args ?? null;
        let contract: ContractHash | undefined;
        let phases: CheckReport["phases"];
        if (script !== undefined) {
          const isBuiltinWorkflow = origin === "builtin";
          const report = await checkedWith(rctx.stepCall, rctx.caller, { file, text: script.text }, boxed, {
            includeInternal: isBuiltinWorkflow,
            origin,
          });
          if (!report.ok) throw new ScriptCheckFailed(report.errors);
          const on = await scriptOn({ file, text: script.text });
          const records = on !== undefined && "subscriptions" in on;
          const issues = inputIssues(report.input, records, input.args);
          if (issues.length > 0) throw new InputInvalid(issues);
          accepted = report.input === undefined || records ? (input.args ?? null) : (input.args ?? {});
          contract = report.contract;
          phases = report.phases;
        }
        if (boxed) await ensureBoxAvailable(origin === "user" ? "user workflow run" : "workflow run");
        const born = await grantOfRun(rctx.caller, script?.text, file, accepted, input.allow?.rules);
        if (born !== undefined) api.issueToken("run", run, { grant: born, parent: rctx.caller });
        await rctx.emit(RunRequested, {
          run,
          file,
          args: accepted,
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(script === undefined ? {} : { hash: script.hash }),
          ...(contract === undefined ? {} : { contract }),
          ...(phases === undefined ? {} : { phases }),
          ...(boxed ? { box: true } : {}),
          ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
          ...(input.version === undefined ? {} : { version: input.version }),
          ...(input.directory === undefined ? {} : { directory: input.directory }),
          ...(input.parent === undefined ? {} : { parent: input.parent }),
          ...(concurrency === undefined ? {} : { concurrency }),
          ...(limits === undefined ? {} : { limits }),
          ...(deadline === undefined ? {} : { deadline }),
          ...(input.allow === undefined ? {} : { allow: input.allow }),
        });
        watchDeadline(run);
        return run;
      }

      const runner = new WorkflowRunner({
        api,
        db: wfDb,
        store,
        parkAfterMs: opts.parkAfterMs ?? DEFAULT_PARK_AFTER_MS,
        boxFor,
        requireRunBox,
        checkRunPolicy,
        describe,
        emitTypesOf,
        recordType: (name) => emits.get(name) ?? api.recordType(name),
        actionFor,
        actionNameOf,
        startChildFlow: async ({ workflowId, input, callerRun, stepKey, operationId }) => {
          const current = workflowOf(workflowId);
          const caller = callerOf(principalOf("run", callerRun));
          const args = current.latest.input === undefined ? undefined : input;
          return requestRun(
            {
              caller,
              operationId,
              emit: (type, data) => emitSynced(type, data, { id: recordId(`${operationId}/emit/1`) }),
              stepCall: (target, stepInput) => api.call(target, stepInput),
            },
            {
              ...registeredTarget(current, undefined, caller),
              args,
              parent: { run: callerRun, step: stepKey },
            },
          );
        },
        continueAsNewRun: async ({ oldRun, nextInput, label }) => {
          const facts = known(oldRun);
          const oldState = syncedStore().get(oldRun);
          clearDeadlineTimer(oldRun);
          const nextRun = runIndex.issue(`${oldRun}/continue` as OperationId);

          // Inherit the grant and authority parent from `oldRun`.
          const currentRights = api.rights(callerOf(principalOf("run", oldRun)));
          if (currentRights !== "unlimited") {
            const initialGrant = initialRunGrantOf(journal(), oldRun);
            const rawParent = initialGrant?.parent?.principal;
            const parsedParentRun = rawParent?.kind === "run" ? RunId.safeParse(rawParent.id) : undefined;
            const effectiveParent =
              parsedParentRun?.success
                ? principalOf("run", syncedStore().followSuperseded(parsedParentRun.data))
                : rawParent;
            const parent = effectiveParent === undefined ? ({ kind: "host" } as const) : callerOf(effectiveParent);
            api.issueToken("run", nextRun, { grant: currentRights, parent });
          }

          const effectiveDeadline = deadlineOf(journal(), oldRun);
          const existingHold = activeHold(journal(), oldRun);
          const nextLabel = label ?? facts.label;
          const nextBoxed = effectiveRunBox(facts);
          const requestedPayload = {
            run: nextRun,
            file: facts.file,
            args: nextInput ?? null,
            ...(facts.hash === undefined ? {} : { hash: facts.hash }),
            ...(facts.contract === undefined ? {} : { contract: facts.contract }),
            ...(oldState?.requested.phases === undefined ? {} : { phases: oldState.requested.phases }),
            ...(nextLabel === undefined ? {} : { label: nextLabel }),
            ...(nextBoxed ? { box: true } : {}),
            continuedFrom: oldRun,
            ...(facts.workflow === undefined ? {} : { workflow: facts.workflow }),
            ...(facts.version === undefined ? {} : { version: facts.version }),
            ...(facts.installation === undefined ? {} : { installation: facts.installation }),
            ...(facts.directory === undefined ? {} : { directory: facts.directory }),
            ...(facts.parent === undefined ? {} : { parent: facts.parent }),
            ...(facts.concurrency === undefined ? {} : { concurrency: facts.concurrency }),
            ...(facts.limits === undefined ? {} : { limits: facts.limits }),
            ...(effectiveDeadline === undefined ? {} : { deadline: effectiveDeadline }),
            ...(facts.allow === undefined ? {} : { allow: facts.allow }),
          };

          if (wfDb.open) {
            api.db.transaction((tx) => {
              const supRec = tx.emit(RunSuperseded, { run: oldRun, by: nextRun, reason: "continued-as-new" });
              runner.markSynced(supRec.id);
              wfDb.markRunSuperseded(tx.client, oldRun, nextRun, {
                at: Number(supRec.at),
                seq: supRec.seq,
                recordId: supRec.id,
                continued: true,
              });
              const reqRec = tx.emit(RunRequested, requestedPayload);
              runner.markSynced(reqRec.id);
              wfDb.upsertRunRequested(tx.client, requestedPayload, {
                at: Number(reqRec.at),
                seq: reqRec.seq,
                recordId: reqRec.id,
                continuedFrom: oldRun,
              });
              if (existingHold !== undefined) {
                const holdRec = tx.emit(RunHoldRequested, { run: nextRun, tree: existingHold.tree, effects: "deny" });
                runner.markSynced(holdRec.id);
                wfDb.syncRecord(tx.client, holdRec);
              }
            });
          } else {
            await api.emit(RunSuperseded, { run: oldRun, by: nextRun, reason: "continued-as-new" });
            await api.emit(RunRequested, requestedPayload);
            if (existingHold !== undefined) {
              await api.emit(RunHoldRequested, { run: nextRun, tree: existingHold.tree, effects: "deny" });
            }
          }
          watchDeadline(nextRun);
          return nextRun;
        },
        cancelTree: (run) => cancelTree(run),
        watchDeadline,
        inputIssues,
        outcomeOf,
        storedVersion: (id, version) => storedVersion(api.home(), id, version),
        errors: {
          refusal: (code, message) => new RunRefusal(code, message),
          usesRefused: (refused, who) => new UsesRefused(refused, who),
        },
      });

      api.offer(SIGNAL_HANDLER, {
        signal: SessionEventObserved,
        run: (payload) => {
          runner.observeSessionEvent(payload);
        },
      });

      const actionRequestCtx = (ctx: ActionContext): RunRequestCtx => ({
        caller: ctx.caller,
        operationId: ctx.operationId,
        emit: (type, data) => emitSynced(type, data, { ctx }),
        stepCall: (target, input) => ctx.step(target, input),
      });

      /**
       * `Amend` a run (`workflow.revise` or edited/`from` `workflow.resume`):
       * 1. Validate target script, TypeScript check, input schema, and narrowed grant BEFORE touching `oldRun`.
       * 2. Quiesce `oldRun`, emit `RunSuperseded`, issue `newRun` token, emit `RunRequested` (`resumedFrom: oldRun`),
       *    carrying over effective deadline and active hold.
       * 3. Wait for `newRun` to hit its first park/pause/finish (milliseconds via cache) so orphans of `oldRun`
       *    are cleaned up and an exact `revision` report is returned.
       */
      const amendRun = async (
        ctx: ActionContext,
        oldRun: RunId,
        input: { file?: string; id?: string; version?: WorkflowVersion; latest?: boolean; from?: string },
      ): Promise<{ run: RunId; superseded: RunId; finished: boolean; revision: RevisionReport }> => {
        const facts = known(oldRun);
        const oldStatus = statusOf(journal(), oldRun, syncedStore());
        if (oldStatus.supersededBy !== undefined || oldStatus.outcome?.status === "cancelled" || oldStatus.outcome?.status === "superseded") {
          const reason = oldStatus.supersededBy !== undefined ? `superseded by ${oldStatus.supersededBy}` : (oldStatus.outcome?.status ?? "not revisable");
          throw new RunRefusal("not-revisable", `the run "${oldRun}" is ${reason} and cannot be revised`);
        }

        // Resolve target file + workflow/version consistently.
        const wantsRegistered = input.latest === true || input.version !== undefined || input.id !== undefined;
        if (wantsRegistered && input.file !== undefined) {
          throw new RunRefusal("revise-what", "a revision names either `file` or a registered workflow (`id`/`version`/`latest`), not both");
        }
        let target: { file: string; workflow?: WorkflowId; version?: WorkflowVersion };
        if (wantsRegistered) {
          const targetId = input.id ?? facts.workflow;
          if (targetId === undefined) {
            throw new RunRefusal("revise-what", `the run "${oldRun}" is not a registered workflow: pass \`file\` or \`id\``);
          }
          const registered = workflowOf(targetId);
          const resolved = registeredTarget(registered, input.latest === true ? undefined : input.version, ctx.caller);
          target = { file: resolved.file, workflow: resolved.workflow, version: resolved.version };
        } else if (input.file !== undefined) {
          // Arbitrary file outside a registered version: clear old workflow/version so storedVersion won't mismatch.
          target = { file: resolveFile(opts.root, input.file) };
        } else {
          // Re-read current facts.file from disk.
          const isStored =
            facts.workflow !== undefined &&
            facts.version !== undefined &&
            storedEntry(api.home(), facts.workflow, facts.version) === facts.file;
          target = isStored
            ? { file: facts.file, workflow: facts.workflow, version: facts.version }
            : { file: facts.file };
        }

        // Step 1: Validate BEFORE stopping or mutating `oldRun`!
        if (input.from !== undefined) {
          const oldState = syncedStore().get(oldRun);
          if (oldState === undefined || !fromMatchesRecordedRun(oldState, input.from)) {
            throw new RunRefusal(
              "unknown-from",
              `from "${input.from}" matched no recorded step, branch, or phase in run "${oldRun}"`,
            );
          }
        }
        const closure = hashScriptClosure(target.file);
        if (closure === undefined) {
          throw new RunRefusal("script-unreadable", `the script "${target.file}" cannot be read`);
        }
        const origin = originOfWorkflow(target.workflow, target.version, target.file);
        const boxed = facts.box === true || requiresBox(origin);
        const isBuiltinWorkflow = origin === "builtin";
        const report = await checked(ctx, { file: target.file, text: closure.text }, boxed, {
          includeInternal: isBuiltinWorkflow,
          origin,
        });
        if (!report.ok) throw new ScriptCheckFailed(report.errors);
        if (boxed) await ensureBoxAvailable(origin === "user" ? "user workflow revision" : "workflow revision");
        const on = await scriptOn({ file: target.file, text: closure.text });
        const records = on !== undefined && "subscriptions" in on;
        const issues = inputIssues(report.input, records, facts.args);
        if (issues.length > 0) throw new InputInvalid(issues);

        // Compute narrowed grant against original authority ceiling + current parent rights + allow policy.
        const initialGrant = initialRunGrantOf(journal(), oldRun);
        const rawParent = initialGrant?.parent?.principal;
        const parsedParentRun = rawParent?.kind === "run" ? RunId.safeParse(rawParent.id) : undefined;
        const effectiveParent =
          parsedParentRun?.success
            ? principalOf("run", syncedStore().followSuperseded(parsedParentRun.data))
            : rawParent;
        const parent = effectiveParent === undefined ? ctx.caller : callerOf(effectiveParent);
        const policy = facts.allow;
        const intrinsic = `emit:${SCRIPT_TYPES}*`;
        const declared = await grantOfRun(parent, closure.text, target.file, facts.args, policy?.rules);
        let rules = declared;
        if (initialGrant !== undefined) {
          const requested = (declared === undefined ? initialGrant.rules : specsOf(declared)).filter((spec) => spec !== intrinsic);
          const original = narrow(grant(initialGrant.rules), requested, { irreversible: (name) => api.effectOf(name) === "irreversible" });
          if ("refused" in original) throw new UsesRefused(original.refused);
          const current = api.narrow(parent, specsOf(original.rules));
          if ("refused" in current) throw new UsesRefused(current.refused);
          rules = grant([...specsOf(current.rules), intrinsic]);
        }

        // Step 2: Supersede `oldRun` and start `newRun`.
        const launched = await changeControl(oldRun, async () => {
          const recheck = statusOf(journal(), oldRun, syncedStore());
          if (recheck.supersededBy !== undefined || recheck.outcome?.status === "cancelled" || recheck.outcome?.status === "superseded") {
            const reason = recheck.supersededBy !== undefined ? `superseded by ${recheck.supersededBy}` : (recheck.outcome?.status ?? "not revisable");
            throw new RunRefusal("not-revisable", `the run "${oldRun}" is ${reason} and cannot be revised`);
          }
          clearDeadlineTimer(oldRun);
          await runner.quiesceRun(oldRun);

          const newRun = runIndex.issue(ctx.operationId);
          const amendReady = runner.registerAmend(newRun, oldRun, input.from);

          if (rules !== undefined) api.issueToken("run", newRun, { grant: rules, parent });

          const effectiveDeadline = deadlineOf(journal(), oldRun);
          const existingHold = activeHold(journal(), oldRun);

          const requestedPayload = {
            run: newRun,
            file: target.file,
            args: facts.args ?? null,
            hash: closure.hash,
            ...(report.contract === undefined ? {} : { contract: report.contract }),
            ...(report.phases === undefined ? {} : { phases: report.phases }),
            ...(facts.label === undefined ? {} : { label: facts.label }),
            ...(boxed ? { box: true } : {}),
            resumedFrom: oldRun,
            ...(input.from === undefined ? {} : { from: input.from }),
            ...(target.workflow === undefined ? {} : { workflow: target.workflow }),
            ...(target.version === undefined ? {} : { version: target.version }),
            ...(facts.installation === undefined ? {} : { installation: facts.installation }),
            ...(facts.directory === undefined ? {} : { directory: facts.directory }),
            ...(facts.parent === undefined ? {} : { parent: facts.parent }),
            ...(facts.concurrency === undefined ? {} : { concurrency: facts.concurrency }),
            ...(facts.limits === undefined ? {} : { limits: facts.limits }),
            ...(effectiveDeadline === undefined ? {} : { deadline: effectiveDeadline }),
            ...(policy === undefined ? {} : { allow: policy }),
          };
          if (wfDb.open) {
            ctx.db.transaction((tx) => {
              const supRec = tx.emit(RunSuperseded, { run: oldRun, by: newRun, reason: "revised" });
              runner.markSynced(supRec.id);
              wfDb.markRunSuperseded(tx.client, oldRun, newRun, { at: Number(supRec.at), seq: supRec.seq, recordId: supRec.id });
              const reqRec = tx.emit(RunRequested, requestedPayload);
              runner.markSynced(reqRec.id);
              wfDb.upsertRunRequested(tx.client, requestedPayload, { at: Number(reqRec.at), seq: reqRec.seq, recordId: reqRec.id });
              if (existingHold !== undefined) {
                const holdRec = tx.emit(RunHoldRequested, { run: newRun, tree: existingHold.tree, effects: "deny" });
                runner.markSynced(holdRec.id);
                wfDb.syncRecord(tx.client, holdRec);
              }
            });
          } else {
            await ctx.emit(RunSuperseded, { run: oldRun, by: newRun, reason: "revised" });
            await ctx.emit(RunRequested, requestedPayload);
            if (existingHold !== undefined) {
              await ctx.emit(RunHoldRequested, { run: newRun, tree: existingHold.tree, effects: "deny" });
            }
          }
          watchDeadline(newRun);
          return { newRun, amendReady };
        });

        // Step 3: Wait for `newRun` to hit first park/pause/finish and return exact revision summary.
        const { revision, finished } = await launched.amendReady;
        return { run: launched.newRun, superseded: oldRun, finished, revision };
      };

      // --- actions -------------------------------------------------------------------------

      api.action(
        action(workflowStart, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            if ((input.id === undefined) === (input.file === undefined)) {
              throw new RunRefusal("start-what", "a start names the workflow to run: its id, or a script file, one of the two");
            }
            if (input.version !== undefined && input.id === undefined) {
              throw new RunRefusal("start-what", "a version is the version of a registered workflow: name it with `id`");
            }
            const target =
              input.id === undefined
                ? { file: resolveFile(opts.root, input.file ?? "") }
                : registeredTarget(workflowOf(input.id), input.version, ctx.caller);
            const run = await requestRun(actionRequestCtx(ctx), {
              ...target,
              args: input.args,
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.box === undefined ? {} : { box: input.box }),
              ...(input.directory === undefined ? {} : { directory: input.directory }),
              ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
              ...(input.limits === undefined ? {} : { limits: input.limits }),
              ...(input.allow === undefined
                ? {}
                : { allow: { rules: input.allow, version: createHash("sha256").update(JSON.stringify(input.allow)).digest("hex") } }),
            });
            if (input.wait !== true) return { run, finished: false };
            const status = await settle(run, input.timeoutMs, true, input.includeResult ?? true);
            return { ...status, finished: status.state === "finished" };
          },
        }),
      );

      api.action(
        action(workflowWait, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            if (!runExists(journal(), run)) throw new RunRefusal("unknown-run", `unknown run "${run}"`);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `wait for the run "${run}"`);
            return showing(await settle(run, input.timeoutMs, true, input.includeResult ?? true), ctx);
          },
        }),
      );

      api.action(
        action(workflowInspect, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            const reader = journal();
            // Read-only inspection is gated by AccessControl (`call:workflow.inspect`), which is not
            // in default grants; explicitly granted diagnostic sessions (e.g. triage) may inspect any run.
            const run =
              runIndex.resolve(input.run, (id) => isOwnerOrStarter(ctx.caller, ownerOfRun(reader, id))) ??
              runIndex.require(input.run);
            const inspection = inspectRun(reader, run, api.artifacts, {
              ...(input.section === undefined ? {} : { section: input.section }),
              ...(input.step === undefined ? {} : { step: input.step }),
              ...(input.historical === undefined ? {} : { historical: input.historical }),
              ...(input.includePrompt === undefined ? {} : { includePrompt: input.includePrompt }),
              ...(input.includeArgs === undefined ? {} : { includeArgs: input.includeArgs }),
              ...(input.includeResult === undefined ? {} : { includeResult: input.includeResult }),
              ...(input.field === undefined ? {} : { field: input.field }),
              ...(input.offsetBytes === undefined ? {} : { offsetBytes: input.offsetBytes }),
              ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
              ...(runner.revisionOf(run) === undefined ? {} : { revision: runner.revisionOf(run) }),
            });
            if (inspection === undefined) throw new RunRefusal("unknown-run", `unknown run "${run}"`);
            return inspection;
          },
        }),
      );

      const RunsCursorKey = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);
      const IndexCursorKey = z.number().int().nonnegative();
      const StringCursorKey = z.string().min(1);
      const InstallCursorKey = z.tuple([InstallationId, z.number().int().nonnegative()]);
      const RegisterCursorKey = z.tuple([WorkflowId, WorkflowVersion, z.number().int().nonnegative()]);
      const registerReceipts = new Map<
        string,
        { id: WorkflowId; version: WorkflowVersion; description: EntityDescription; added: boolean; rechecked: Array<{ id: WorkflowId; version: WorkflowVersion; ok: boolean }> }
      >();

      api.action(
        action(workflowRuns, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            const reader = journal();
            const folded = syncedStore();
            const ids = wfDb.open ? wfDb.listRunIds() : runIds(reader);
            const allIds = ids.length > 0 ? ids : runIds(reader);
            const limit = input.limit ?? 20;
            const filterHash = hashCursorFilter({
              state: input.state ?? null,
              workflow: input.workflow ?? null,
              directory: input.directory ?? null,
              timer: input.timer ?? null,
              since: input.since ?? null,
            });
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: "workflow.runs",
                    filterHash,
                    keySchema: RunsCursorKey,
                  }).key;

            const matching = allIds
              .filter((run) => isOwnerOrStarter(ctx.caller, ownerOfRun(reader, run)))
              .map((run) => {
                const state = folded.get(run);
                return {
                  run,
                  requestedAt: state?.requestedAt ?? 0,
                  workflow: state?.requested.workflow,
                  directory: state?.requested.directory,
                  ...(input.timer === undefined ? {} : { timer: triggerTimerOf(reader, folded, state) }),
                };
              })
              .filter((item) => input.workflow === undefined || item.workflow === input.workflow)
              .filter((item) => input.directory === undefined || item.directory === input.directory)
              .filter((item) => input.timer === undefined || item.timer === input.timer)
              .filter((item) => input.since === undefined || item.requestedAt >= input.since)
              .filter((item) => input.state === undefined || statusOf(reader, item.run, folded).state === input.state)
              .sort((a, b) => b.requestedAt - a.requestedAt || (b.run < a.run ? -1 : b.run > a.run ? 1 : 0));

            const total = matching.length;
            const afterCursor =
              after === undefined
                ? matching
                : matching.filter(
                    (item) =>
                      item.requestedAt < after[0] || (item.requestedAt === after[0] && item.run < after[1]),
                  );
            const hasMore = afterCursor.length > limit;
            const page = hasMore ? afterCursor.slice(0, limit) : afterCursor;
            const last = page.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({ a: "workflow.runs", f: filterHash, k: [last.requestedAt, last.run] as const })
                : undefined;

            return {
              entries: page.map((item) => runEntry(reader, item.run, folded)),
              total,
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          },
        }),
      );

      const stats = new StatsFold();

      api.action(
        action(workflowStats, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            stats.catchUp(journal());
            const common = {
              ...(input.since === undefined ? {} : { since: input.since }),
              ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
              ...(input.section === undefined ? {} : { section: input.section }),
              ...(input.includeCaveats === undefined ? {} : { includeCaveats: input.includeCaveats }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            };
            if (input.id === undefined) {
              if (input.compare !== undefined) throw new RunRefusal("compare-what", "a comparison is of two versions of one workflow: name its id");
              return stats.answer(common);
            }
            const id = workflowOf(input.id).id;
            const versionNamed = (text: string): WorkflowVersion => {
              const full = WorkflowVersion.safeParse(text);
              if (full.success) return full.data;
              const found = stats.versionsOf(id).filter((version) => version.startsWith(text));
              const [only] = found;
              if (only === undefined || found.length > 1) {
                throw new RunRefusal("unknown-version", `"${text}" names ${found.length === 0 ? "no version" : "more than one version"} of ${id} that ran`);
              }
              return only;
            };
            return stats.answer({
              ...common,
              id,
              ...(input.compare === undefined ? {} : { compare: [versionNamed(input.compare[0]), versionNamed(input.compare[1])] as const }),
            });
          },
        }),
      );

      api.action(
        action(workflowCheck, {
          recovery: "repeat",
          effect: "read",
          world: "local",
          run: async (input, ctx) => {
            const file = resolveFile(opts.root, input.file);
            const script = hashScriptClosure(file);
            if (script === undefined) throw new RunRefusal("script-unreadable", `the script "${file}" cannot be read`);
            const report = await checked(ctx, { file, text: script.text }, defaultBoxFor("user"), { origin: "user" });
            const includeSchemas = input.includeSchemas ?? true;
            const limit = input.limit ?? 10;
            const section = input.section ?? "errors";
            const filterHash = hashCursorFilter({ file, section, includeSchemas });
            const start =
              input.cursor === undefined
                ? 0
                : decodeCursor(input.cursor, {
                    action: "workflow.check",
                    filterHash,
                    keySchema: IndexCursorKey,
                  }).key + 1;

            const allErrors = report.errors;
            const allWarnings = report.warnings ?? [];
            const allEmits = includeSchemas ? (report.emits ?? []) : [];

            const paginate = <T>(items: readonly T[]) => {
              const remaining = items.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.check", f: filterHash, k: start + page.length - 1 })
                  : undefined;
              return { page, total: items.length, nextCursor };
            };

            const errorsPage = section === "errors" ? paginate(allErrors) : { page: allErrors.slice(0, limit), total: allErrors.length, nextCursor: undefined };
            const warningsPage = section === "warnings" ? paginate(allWarnings) : { page: allWarnings.slice(0, limit), total: allWarnings.length, nextCursor: undefined };
            const emitsPage = section === "emits" ? paginate(allEmits) : { page: allEmits.slice(0, limit), total: allEmits.length, nextCursor: undefined };

            const activeCursor =
              section === "warnings"
                ? warningsPage.nextCursor
                : section === "emits"
                  ? emitsPage.nextCursor
                  : errorsPage.nextCursor;

            return {
              file: report.file,
              ok: report.ok,
              note: report.note,
              ...(report.description === undefined ? {} : { description: report.description }),
              ...(report.contract === undefined ? {} : { contract: report.contract }),
              ...(includeSchemas && report.input !== undefined ? { input: report.input } : {}),
              ...(includeSchemas && report.output !== undefined ? { output: report.output } : {}),
              ...(report.phases === undefined || report.phases.length === 0 ? {} : { phases: report.phases }),
              ...(errorsPage.page.length === 0 ? {} : { errors: errorsPage.page }),
              ...(errorsPage.total > errorsPage.page.length ? { errorsTotal: errorsPage.total } : {}),
              ...(warningsPage.page.length === 0 ? {} : { warnings: warningsPage.page }),
              ...(warningsPage.total > warningsPage.page.length ? { warningsTotal: warningsPage.total } : {}),
              ...(emitsPage.page.length === 0 ? {} : { emits: emitsPage.page }),
              ...(emitsPage.total > emitsPage.page.length ? { emitsTotal: emitsPage.total } : {}),
              ...(activeCursor === undefined ? {} : { nextCursor: activeCursor, hasMore: true as const }),
            };
          },
        }),
      );

      api.action(
        action(workflowGuide, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: async (input, ctx) => {
            const { actions, callable, blocks } = await catalogueFor(ctx, api.rights(ctx.caller));
            return guideFor(actions, callable, triggersNow(), blocks, {
              ...(input.section === undefined ? {} : { section: input.section }),
              ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
              ...(input.names === undefined ? {} : { names: input.names }),
              ...(input.includeGenerated === undefined ? {} : { includeGenerated: input.includeGenerated }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
              ...(input.offsetBytes === undefined ? {} : { offsetBytes: input.offsetBytes }),
              ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
            });
          },
        }),
      );

      const pauseTree = async (run: RunId, ctx: ActionContext): Promise<void> => {
        await changeControl(run, async () => {
          const status = statusOf(journal(), run, syncedStore());
          if (status.state !== "finished" && status.manualPause === undefined) {
            await emitSynced(RunPauseRequested, { run }, { ctx });
          }
        });
        for (const child of syncedStore().childrenOf(run)) {
          const latestChild = syncedStore().followSuperseded(child);
          if (statusOf(journal(), latestChild, syncedStore()).state !== "finished") await pauseTree(latestChild, ctx);
        }
      };

      const continueChildren = async (run: RunId, ctx: ActionContext): Promise<void> => {
        for (const child of syncedStore().childrenOf(run)) {
          const latestChild = syncedStore().followSuperseded(child);
          await changeControl(latestChild, async () => {
            const pause = activeManualPause(journal(), latestChild);
            if (pause !== undefined) await emitSynced(RunContinued, { run: latestChild, pause: String(pause.id) }, { ctx });
          });
          await continueChildren(latestChild, ctx);
        }
      };

      api.action(
        action(workflowPause, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `pause the run "${run}"`);
            if (input.effects === "deny") {
              const held = await changeControl(run, async () => {
                const status = statusOf(journal(), run, syncedStore());
                if (status.state !== "finished" && activeHold(journal(), run) === undefined) {
                  await emitSynced(RunHoldRequested, { run, tree: input.tree === true, effects: "deny" }, { ctx });
                }
                return statusOf(journal(), run, syncedStore());
              });
              return showing(held, ctx);
            }
            await pauseTree(run, ctx);
            return showing(statusOf(journal(), run, syncedStore()), ctx);
          },
        }),
      );

      const extendTree = async (run: string, from: number, to: number, ctx: ActionContext): Promise<void> => {
        const latest = syncedStore().followSuperseded(RunId.parse(run));
        await changeControl(latest, async () => {
          const pause = activeManualPause(journal(), latest);
          const releaseDeadline = pause !== undefined && deadlineReached(pause) !== undefined;
          if (wfDb.open) {
            ctx.db.transaction((tx) => {
              const extRec = tx.emit(RunDeadlineExtended, { run: latest, deadline: to });
              runner.markSynced(extRec.id);
              wfDb.syncRecord(tx.client, extRec);
              if (releaseDeadline) {
                const contRec = tx.emit(RunContinued, { run: latest, pause: String(pause.id) });
                runner.markSynced(contRec.id);
                wfDb.syncRecord(tx.client, contRec);
              }
            });
          } else {
            await ctx.emit(RunDeadlineExtended, { run: latest, deadline: to });
            if (releaseDeadline) {
              await ctx.emit(RunContinued, { run: latest, pause: String(pause.id) });
            }
          }
        });
        watchDeadline(latest);
        for (const child of syncedStore().childrenOf(latest)) {
          const latestChild = syncedStore().followSuperseded(child);
          if (statusOf(journal(), latestChild, syncedStore()).state !== "finished" && deadlineOf(journal(), latestChild) === from) {
            await extendTree(latestChild, from, to, ctx);
          }
        }
      };

      api.action(
        action(workflowExtend, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `extend the run "${run}"`);
            const extended = await changeControl(run, async () => {
              if (statusOf(journal(), run, syncedStore()).state === "finished") throw new RunRefusal("finished", `the run "${run}" has finished`);
              const current = deadlineOf(journal(), run);
              if (current === undefined) throw new RunRefusal("no-deadline", `the run "${run}" has no deadline to extend`);
              return { from: current, to: Math.max(current, clockNow()) + input.by };
            });
            await extendTree(run, extended.from, extended.to, ctx);
            return showing(statusOf(journal(), run, syncedStore()), ctx);
          },
        }),
      );

      api.action(
        action(workflowContinue, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `continue the run "${run}"`);
            const released = await changeControl(run, async () => {
              const pause = activeManualPause(journal(), run);
              const hold = activeHold(journal(), run);
              if (hold !== undefined && String(hold.id) === input.pause) {
                await emitSynced(RunContinued, { run, pause: input.pause }, { ctx });
                return false;
              }
              if (pause === undefined || String(pause.id) !== input.pause) return false;
              if (deadlineReached(pause) !== undefined) {
                throw new RunRefusal("deadline", `the run "${run}" reached its deadline: give it more time with workflow.extend, or cancel it`);
              }
              await emitSynced(RunContinued, { run, pause: input.pause }, { ctx });
              return true;
            });
            if (released) await continueChildren(run, ctx);
            return showing(statusOf(journal(), run, syncedStore()), ctx);
          },
        }),
      );

      api.action(
        action(workflowResume, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            const facts = known(run);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `resume the run "${run}"`);

            // 1. Explicit choice answers a paused run in place (same `run`).
            if (input.choice !== undefined) {
              if (input.choice !== "cancel" && effectiveRunBox(facts)) {
                await ensureBoxAvailable(`workflow.resume (${run})`);
              }
              const resolved = await runner.resolvePause(run, input.choice);
              return { run, finished: resolved.finished };
            }

            // 2. Determine whether script closure changed on disk, `from` was requested, or run already finished.
            // Note: a stored registered version copy is immutable — tampering on disk is caught by `storedVersion`
            // on the same run rather than silently creating a revision.
            const state = syncedStore().get(run);
            const stored =
              facts.workflow !== undefined && facts.version !== undefined
                ? storedVersion(api.home(), facts.workflow, facts.version)
                : undefined;
            const isStoredCopy =
              stored !== undefined && ("problem" in stored || stored.entry === facts.file);
            const closure = hashScriptClosure(facts.file);
            const edited = !isStoredCopy && closure !== undefined && facts.hash !== undefined && closure.hash !== facts.hash;

            if (edited || input.from !== undefined || state?.finished !== undefined) {
              const amended = await amendRun(ctx, run, {
                ...(input.from === undefined ? {} : { from: input.from }),
              });
              return {
                run: amended.run,
                superseded: amended.superseded,
                finished: amended.finished,
                ...(edited ? { revision: formatRevisionReport(amended.revision, amended.run, input.detail ?? "summary") } : {}),
              };
            }

            // 3. Unedited, non-finished run without `from`: continue the SAME run.
            if (effectiveRunBox(facts)) {
              await ensureBoxAvailable(`workflow.resume (${run})`);
            }
            if (state?.paused !== undefined) {
              const resolved = await runner.resolvePause(run, "retry");
              return { run, finished: resolved.finished };
            }
            runner.wakeRun(run);
            return { run, finished: false };
          },
        }),
      );

      api.action(
        action(workflowRevise, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            known(run);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `revise the run "${run}"`);
            const amended = await amendRun(ctx, run, {
              ...(input.file === undefined ? {} : { file: input.file }),
              ...(input.id === undefined ? {} : { id: input.id }),
              ...(input.version === undefined ? {} : { version: input.version }),
              ...(input.latest === undefined ? {} : { latest: input.latest }),
              ...(input.from === undefined ? {} : { from: input.from }),
            });
            return {
              run: amended.run,
              superseded: amended.superseded,
              finished: amended.finished,
              revision: formatRevisionReport(amended.revision, amended.run, input.detail ?? "summary"),
            };
          },
        }),
      );

      api.action(
        action(workflowCancel, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            known(run);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `cancel the run "${run}"`);
            await cancelTree(run, ctx);
            return { run, finished: true };
          },
        }),
      );

      api.action(
        action(workflowStop, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const run = runOf(input.run, ctx.caller);
            known(run);
            mayAct(ctx.caller, ownerOfRun(journal(), run), `stop the run "${run}"`);
            if (input.at === undefined) {
              await cancelTree(run, ctx);
              return { run, finished: true };
            }
            const status = statusOf(journal(), run, syncedStore());
            if (status.state === "finished") {
              throw new RunRefusal("not-going", `the run "${run}" is not going: there is nothing of it to stop`);
            }
            const at = input.at;
            const except = input.force === true ? [] : syncedStore().openShieldsOf(run).filter((open) => open !== at && keyUnder(open, at));
            const reason = input.reason ?? "stopped by the owner";
            await runner.stopSteps(run, [at], except, reason);
            return { run, finished: false };
          },
        }),
      );

      // --- subscriptions -------------------------------------------------------------------

      const installerOf = (installation: Installation): Caller =>
        installation.installer === undefined ? { kind: "host" } : callerOf(installation.installer);

      const emitRule = `emit:${SCRIPT_TYPES}*`;
      const notEmit = (spec: RuleSpec): boolean => !ruleText(rule(spec)).startsWith("emit:");

      const withinInstaller = (installer: Caller, requested: readonly RuleSpec[]): RuleSpec[] => {
        const kept: RuleSpec[] = [];
        for (const spec of requested) {
          const whole = api.narrow(installer, [spec]);
          if (!("refused" in whole)) {
            kept.push(...specsOf(whole.rules));
            continue;
          }
          const rights = api.rights(installer);
          if (rights === "unlimited") continue;
          for (const held of specsOf(rights)) {
            const inside = narrow(grant([spec]), [held], { irreversible: (name) => api.effectOf(name) === "irreversible" });
            if (!("refused" in inside)) kept.push(...specsOf(inside.rules));
          }
        }
        return kept;
      };

      const setProfile = (id: InstallationId, specs: readonly RuleSpec[], by: Caller): void => {
        api.profile(profileOf(id), () => specs);
        api.setProfile(profileOf(id), specs, by);
      };

      const birth = action("workflow.subscription.birth", {
        description: "Issue the id of the run that a record starts under an installation, and give the run its grant.",
        input: z.object({ installation: z.number().int(), record: z.string().optional() }),
        output: z.object({
          run: RunId.optional(),
          refused: z.string().optional(),
          phases: WorkflowPhases.optional(),
          box: z.boolean().optional(),
        }),
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async ({ installation, record: woken }, ctx) => {
          const reader = journal();
          const found = installationsOf(reader).find((one) => one.seq === installation);
          if (found === undefined || found.removed !== undefined) return {};
          // Prevent reentry: never start an installation on a record emitted (directly or transitively) by its own runs.
          if (woken !== undefined && causedByInstallation(reader, woken, found.id)) return {};
          const installer = installerOf(found);
          if ("refused" in api.narrow(installer, [])) return {};
          const registered = found.workflow === undefined ? undefined : workflowsOf(reader).find((one) => one.id === found.workflow);
          const installedVersion = registered?.versions.find((one) => one.version === found.version);
          if (installedVersion?.broken !== undefined) return {};
          const script = hashScriptClosure(found.file);
          if (script?.hash !== found.hash || (found.version !== undefined && versionOf(found.file) !== found.version)) {
            throw new RunRefusal("script-changed", `the installed script "${found.file}" is not the one that was installed: install it again`);
          }
          const origin = originOfInstallation(found);
          if (strictUserScripts && origin === "user") {
            const issues = await checkUserScriptSecurity({ file: found.file, text: script.text });
            if (issues.length > 0) {
              return { refused: `security: ${issues.map((e) => e.message).join("; ")}` };
            }
          }
          const boxed = found.box === true || requiresBox(origin);
          if (boxed) {
            try {
              await ensureBoxAvailable(`subscription ${found.id}`);
            } catch (error) {
              return { refused: error instanceof Error ? error.message : String(error) };
            }
          }
          const templates = found.uses.filter((use) => isRuleTemplate(use));
          let filled: RuleSpec[] = [];
          if (templates.length > 0) {
            const stored = woken === undefined ? undefined : reader.get(recordId(woken));
            const args = stored === undefined ? undefined : { id: stored.id, type: stored.type, data: stored.data };
            try {
              filled = filledUses(templates, args);
            } catch (error) {
              return { refused: (error as Error).message };
            }
            const held = api.narrow(installer, filled);
            if ("refused" in held) return { refused: new UsesRefused(held.refused.map((text) => text.replace(/^call:/, ""))).message };
            filled = specsOf(held.rules);
          }
          const phases = found.phases ?? installedVersion?.phases ?? (await scriptPhases({ file: found.file, text: script.text }));
          const run = runIndex.issue(ctx.operationId);
          const issued = reader
            .find({ type: CORE_TYPES.accessGranted, field: "principal.id", equals: run })
            .some((row) => (row.data as { principal?: { kind?: unknown } }).principal?.kind === "run");
          if (!issued) {
            const profile = profileRulesOf(reader, found.id) ?? grant([]);
            const rules = withinInstaller(installer, specsOf(profile).filter(notEmit));
            api.issueToken("run", run, { grant: grant([...rules, ...filled, emitRule]), parent: installer });
          }
          return { run, ...(phases === undefined ? {} : { phases }), ...(boxed ? { box: true } : {}) };
        },
      });

      const startRun =
        (installation: Installation): Handler<unknown> =>
        async (_data, ctx, stored) => {
          const { run, phases, box } = await ctx.call(birth, { installation: installation.seq, record: stored.id });
          if (run === undefined) return;
          const boxed = box === true || installation.box === true || requiresBox(originOfInstallation(installation));
          await ctx.emit(
            RunRequested,
            {
              run,
              file: installation.file,
              args: { id: stored.id, type: stored.type, data: stored.data },
              hash: installation.hash,
              contract: installation.contract,
              ...(phases === undefined ? {} : { phases }),
              ...(boxed ? { box: true } : {}),
              ...(installation.workflow === undefined ? {} : { workflow: installation.workflow }),
              ...(installation.version === undefined ? {} : { version: installation.version }),
              installation: installation.id,
            },
          );
        };

      let read: { journal: JournalReader; upTo: Seq; subscribers: Subscriber[] } | undefined;
      api.subscribers(() => {
        const reader = api.journal?.();
        if (reader === undefined) return [];
        if (read?.journal !== reader) read = { journal: reader, upTo: seq(0), subscribers: [] };
        const fresh = reader.query({ types: [SubscriptionInstalled.name, SubscriptionUninstalled.name], from: read.upTo });
        const last = fresh.at(-1);
        if (last === undefined) return read.subscribers;
        read.upTo = last.seq;
        read.subscribers = installationsOf(reader).map(
          (installation): Subscriber => ({
            id: `workflow.on:${installation.id}`,
            queries: installation.on.map((one) => ({ types: [one.type], ...(one.filter === undefined ? {} : { filter: one.filter }) })),
            from: installation.seq,
            ...(installation.removed === undefined ? {} : { until: installation.removed }),
            handler: startRun(installation),
          }),
        );
        return read.subscribers;
      });

      const installScript = async (
        ctx: ActionContext,
        input: { registered?: RegisteredWorkflow; file?: string; description: EntityDescription; box?: boolean; builtin?: Builtin },
      ): Promise<{ id: InstallationId; profile: string; on: Subscription[] }> => {
        const registered = input.registered;
        if (registered?.latest.candidate === true) {
          throw new RunRefusal("candidate", `the workflow ${registered.id} has only a candidate version: it is installed once a version is promoted`);
        }
        const file = registered === undefined ? resolveFile(opts.root, input.file ?? "") : storedOf(registered.id, registered.latest.version);
        const script = hashScriptClosure(file);
        if (script === undefined) throw new RunRefusal("script-unreadable", `the script "${file}" cannot be read`);
        const origin: WorkflowOrigin =
          input.builtin !== undefined || (registered !== undefined && originOfWorkflow(registered.id, registered.latest.version, file) === "builtin")
            ? "builtin"
            : "user";
        const boxed = resolveBoxFlag(input.box, origin, origin === "user" ? "user workflow installation" : "workflow installation");
        const report = await checked(ctx, { file, text: script.text }, boxed, {
          includeInternal: origin === "builtin",
          origin,
        });
        if (!report.ok || report.contract === undefined) throw new ScriptCheckFailed(report.errors);
        if (boxed) await ensureBoxAvailable(origin === "user" ? "user workflow installation" : "workflow installation");
        const contract = report.contract;
        const on = await scriptOn({ file, text: script.text });
        if (on === undefined || "bad" in on || on.subscriptions.length === 0) {
          throw new RunRefusal("nothing-to-start-on", `the script "${file}" has no \`on\`: no record would start it`);
        }
        const uses = await scriptUses({ file, text: script.text });
        const masks = uses !== undefined && "masks" in uses ? uses.masks.map((use) => use.mask).filter(isUse) : [];
        const asker = ctx.caller;
        const narrowed = api.narrow(asker, masks.filter((mask) => !isRuleTemplate(mask)));
        if ("refused" in narrowed) throw new UsesRefused(narrowed.refused.map((text) => text.replace(/^call:/, "")));
        const subscriptions = on.subscriptions.map(({ type, filter }) => ({ type, ...(filter === undefined ? {} : { filter }) }));
        const id = installationIndex.issue(ctx.operationId);
        setProfile(id, [...specsOf(narrowed.rules), emitRule], ctx.caller);
        const installedData = {
          installation: id,
          description: input.description,
          ...(registered === undefined ? {} : { workflow: registered.id, version: registered.latest.version }),
          file,
          hash: script.hash,
          on: subscriptions,
          uses: masks,
          ...(report.input === undefined ? {} : { input: report.input }),
          ...(report.output === undefined ? {} : { output: report.output }),
          contract,
          ...(report.phases === undefined ? {} : { phases: report.phases }),
          ...(asker.kind === "client" && asker.principal !== undefined ? { installer: asker.principal } : {}),
          ...(boxed ? { box: true } : {}),
          ...(input.builtin === undefined ? {} : { builtin: input.builtin }),
        };
        if (wfDb.open) {
          ctx.db.transaction((tx) => {
            const rec = tx.emit(SubscriptionInstalled, installedData);
            runner.markSynced(rec.id);
            wfDb.insertInstallation(tx.client, installedData, { recordId: rec.id, seq: rec.seq });
          });
        } else {
          await ctx.emit(SubscriptionInstalled, installedData);
        }
        return { id, profile: profileOf(id), on: subscriptions };
      };

      api.action(
        action(workflowInstall, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const limit = input.limit ?? 10;
            if (input.cursor !== undefined) {
              const { key: [instId, lastIndex] } = decodeCursor(input.cursor, {
                action: "workflow.install",
                keySchema: InstallCursorKey,
              });
              const found = allInstallations().filter((one) => one.id === instId).at(-1);
              if (found === undefined) throw new RunRefusal("unknown-installation", `no workflow installation "${instId}"`);
              const start = lastIndex + 1;
              const remaining = found.on.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.install", k: [instId, start + page.length - 1] as const })
                  : undefined;
              return {
                id: instId,
                profile: profileOf(instId),
                on: page,
                ...(found.on.length > page.length ? { totalOn: found.on.length } : {}),
                ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              };
            }
            if ((input.id === undefined) === (input.file === undefined)) {
              throw new RunRefusal("install-what", "an installation names the workflow to install: its id, or a script file, one of the two");
            }
            const installed = await installScript(ctx, {
              ...(input.id === undefined ? { file: input.file ?? "" } : { registered: workflowOf(input.id) }),
              description: input.description,
              ...(input.box === undefined ? {} : { box: input.box }),
            });
            const hasMore = installed.on.length > limit;
            const page = hasMore ? installed.on.slice(0, limit) : installed.on;
            const nextCursor =
              hasMore && page.length > 0
                ? encodeCursor({ a: "workflow.install", k: [installed.id, page.length - 1] as const })
                : undefined;
            return {
              id: installed.id,
              profile: installed.profile,
              on: page,
              ...(installed.on.length > page.length ? { totalOn: installed.on.length } : {}),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          },
        }),
      );

      const uninstallOne = async (ctx: ActionContext, id: InstallationId, reason: string): Promise<void> => {
        if (wfDb.open) {
          ctx.db.transaction((tx) => {
            const rec = tx.emit(SubscriptionUninstalled, { installation: id, reason });
            runner.markSynced(rec.id);
            wfDb.markInstallationRemoved(tx.client, id, rec.seq);
          });
        } else {
          await ctx.emit(SubscriptionUninstalled, { installation: id, reason });
        }
        setProfile(id, [], ctx.caller);
      };

      api.action(
        action(workflowUninstall, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const stands = standingInstallations();
            const id = installationIndex.require(input.id, (one) => stands.some((here) => here.id === one));
            const installed = stands.find((one) => one.id === id);
            mayAct(ctx.caller, installed?.installer, `uninstall ${id}`);
            if (installed?.builtin !== undefined) {
              throw new RunRefusal(
                "builtin",
                `${id} is the built-in "${installed.builtin.name}" of the plugin "${installed.builtin.plugin}": it is installed again when the host starts. Turn it off with the option of the plugin`,
              );
            }
            await uninstallOne(ctx, id, "uninstalled");
            return { id };
          },
        }),
      );

      const installationBroken = (one: Installation): string | undefined =>
        one.workflow === undefined
          ? undefined
          : registeredWorkflows().find((wf) => wf.id === one.workflow)?.versions.find((v) => v.version === one.version)?.broken;

      api.action(
        action(workflowInstallationList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            const limit = input.limit ?? 10;
            const detail = input.detail ?? "summary";
            const filterHash = hashCursorFilter({
              workflow: input.workflow ?? null,
              plugin: input.plugin ?? null,
              detail,
            });
            const afterId =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: "workflow.installation.list",
                    filterHash,
                    keySchema: StringCursorKey,
                  }).key;

            const matching = standingInstallations()
              .filter((one) => input.workflow === undefined || one.workflow === input.workflow)
              .filter((one) => input.plugin === undefined || one.builtin?.plugin === input.plugin)
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

            const total = matching.length;
            const afterCursor = afterId === undefined ? matching : matching.filter((one) => one.id > afterId);
            const hasMore = afterCursor.length > limit;
            const page = hasMore ? afterCursor.slice(0, limit) : afterCursor;
            const last = page.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({ a: "workflow.installation.list", f: filterHash, k: String(last.id) })
                : undefined;

            return {
              items: page.map((one) => {
                const broken = installationBroken(one);
                return {
                  id: one.id,
                  description: one.description,
                  ...(one.workflow === undefined ? {} : { workflow: one.workflow }),
                  ...(one.builtin === undefined ? {} : { builtin: one.builtin }),
                  ...(broken === undefined ? {} : { broken: true as const }),
                  ...(detail === "full"
                    ? {
                        ...(one.version === undefined ? {} : { version: one.version }),
                        file: one.file,
                        hash: one.hash,
                        on: one.on,
                      }
                    : {}),
                };
              }),
              total,
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          },
        }),
      );

      api.action(
        action(workflowInstallationGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            const all = allInstallations();
            const id = installationIndex.require(input.id);
            const found = all.filter((one) => one.id === id).at(-1);
            if (found === undefined) throw new RunRefusal("unknown-installation", `no workflow installation "${input.id}"`);
            const limit = input.limit ?? 10;
            const detail = input.detail ?? "summary";
            const includeSchemas = input.includeSchemas === true;
            const filterHash = hashCursorFilter({ id: found.id, detail, includeSchemas });
            const start =
              input.cursor === undefined
                ? 0
                : decodeCursor(input.cursor, {
                    action: "workflow.installation.get",
                    filterHash,
                    keySchema: IndexCursorKey,
                  }).key + 1;
            const remaining = found.on.slice(start);
            const hasMore = remaining.length > limit;
            const onPage = hasMore ? remaining.slice(0, limit) : remaining;
            const nextCursor =
              hasMore && onPage.length > 0
                ? encodeCursor({ a: "workflow.installation.get", f: filterHash, k: start + onPage.length - 1 })
                : undefined;
            const broken = installationBroken(found);
            return {
              id: found.id,
              description: found.description,
              ...(found.workflow === undefined ? {} : { workflow: found.workflow }),
              ...(found.version === undefined ? {} : { version: found.version }),
              on: onPage,
              ...(found.on.length > onPage.length ? { totalOn: found.on.length } : {}),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              ...(broken === undefined ? {} : { broken }),
              ...(found.builtin === undefined ? {} : { builtin: found.builtin }),
              ...(detail === "full"
                ? {
                    file: found.file,
                    hash: found.hash,
                    contract: found.contract,
                    uses: found.uses,
                  }
                : {}),
              ...(includeSchemas
                ? {
                    ...(found.input === undefined ? {} : { input: found.input }),
                    ...(found.output === undefined ? {} : { output: found.output }),
                    ...(detail === "full" ? {} : { uses: found.uses }),
                  }
                : {}),
            };
          },
        }),
      );

      // --- registered workflows -------------------------------------------------------------

      const recheckDependents = async (
        ctx: ActionContext,
        changed: WorkflowId,
        dependents: readonly RegisteredWorkflow[],
      ): Promise<Array<{ id: WorkflowId; version: WorkflowVersion; ok: boolean }>> => {
        const reports = await Promise.all(
          dependents.map((dependent) => {
            const file = storedEntry(api.home(), dependent.id, dependent.latest.version);
            const script = file === undefined ? undefined : hashScriptClosure(file);
            const origin: WorkflowOrigin = dependent.builtin !== undefined ? "builtin" : "user";
            return file === undefined || script === undefined
              ? undefined
              : checked(ctx, { file, text: script.text }, defaultBoxFor(origin), { includeInternal: origin === "builtin", origin });
          }),
        );
        const rechecked: Array<{ id: WorkflowId; version: WorkflowVersion; ok: boolean }> = [];
        for (const [at, dependent] of dependents.entries()) {
          const latest = dependent.latest;
          const report = reports[at];
          const errors = report?.errors ?? [{ file: latest.file, line: 0, column: 0, code: "script-unreadable", message: "the script cannot be read" }];
          const ok = report?.ok === true;
          const now = workflowsOf(journal());
          const calls = latest.calls.map((call): FlowCall => ({
            workflow: call.workflow,
            contract: now.find((one) => one.id === call.workflow)?.latest.contract ?? call.contract,
          }));
          const recheckPayload = { workflow: dependent.id, version: latest.version, because: changed, ok, errors, calls };
          if (wfDb.open) {
            ctx.db.transaction((tx) => {
              const rec = tx.emit(WorkflowRechecked, recheckPayload);
              runner.markSynced(rec.id);
              wfDb.markVersionRechecked(tx.client, recheckPayload);
            });
          } else {
            await ctx.emit(WorkflowRechecked, recheckPayload);
          }
          rechecked.push({ id: dependent.id, version: latest.version, ok });
        }
        return rechecked;
      };

      const registerScript = async (
        ctx: ActionContext,
        file: string,
        existing: RegisteredWorkflow | undefined,
        builtin?: { builtin: Builtin; description: EntityDescription; candidate?: true },
      ) => {
        const script = hashScriptClosure(file);
        const version = versionOf(file);
        if (script === undefined || version === undefined) throw new RunRefusal("script-unreadable", `the script "${file}" cannot be read`);
        const origin: WorkflowOrigin = builtin !== undefined ? "builtin" : "user";
        const boxed = defaultBoxFor(origin);
        const report = await checked(ctx, { file, text: script.text }, boxed, {
          includeInternal: builtin !== undefined,
          origin,
        });
        if (!report.ok || report.contract === undefined) throw new ScriptCheckFailed(report.errors);
        const described = EntityDescription.safeParse(builtin?.description ?? report.description);
        if (!described.success) {
          throw new RunRefusal(
            "no-description",
            `a registered workflow says what it is: give workflow({ description }) a few words, ${String(DESCRIPTION_MIN)} to ${String(DESCRIPTION_MAX)} characters on one line`,
          );
        }
        const description = described.data;
        const describeBoxed = describeRequiresBox(origin, boxed);
        if (describeBoxed) await ensureBoxAvailable("workflow.register");
        const declared = await describe(file, boxFor(describeBoxed));
        const name = "described" in declared ? declared.described.name : undefined;
        const holder = name === undefined ? undefined : workflowsOf(journal()).find((one) => one.id !== existing?.id && one.latest.name === name);
        if (holder !== undefined) {
          throw new RunRefusal("name-taken", `the name "${String(name)}" is used by the workflow ${holder.id}: a workflow takes a name of its own, its records are written under it`);
        }
        if (
          existing !== undefined &&
          existing.latest.version === version &&
          existing.latest.description === description &&
          !(existing.latest.candidate === true && builtin?.candidate !== true)
        ) {
          storeVersion(api.home(), existing.id, version, file);
          linkOfferedPackages(api.home(), scriptPackages().packages);
          return { id: existing.id, version, description: existing.latest.description, added: false, rechecked: [] };
        }
        const id = existing?.id ?? workflowIndex.issue(ctx.operationId);
        storeVersion(api.home(), id, version, file);
        linkOfferedPackages(api.home(), scriptPackages().packages);
        const uses = await scriptUses({ file, text: script.text });
        const reads = await scriptReads({ file, text: script.text });
        const on = await scriptOn({ file, text: script.text });
        const subscriptions = on === undefined || "bad" in on ? [] : on.subscriptions.map(({ type, filter }) => ({ type, ...(filter === undefined ? {} : { filter }) }));
        const masks = uses !== undefined && "masks" in uses ? uses.masks.map((use) => use.mask).filter(isUse) : [];
        const workflows = workflowsOf(journal());
        const calls = masks.flatMap((mask): FlowCall[] => {
          const called = workflows.find((one) => flowActionName(one.id) === useName(mask));
          return called === undefined ? [] : [{ workflow: called.id, contract: called.latest.contract }];
        });
        const regPayload = {
          workflow: id,
          version,
          file,
          description,
          ...(report.input === undefined ? {} : { input: report.input }),
          ...(report.output === undefined ? {} : { output: report.output }),
          contract: report.contract,
          uses: masks,
          calls,
          ...(name === undefined ? {} : { name }),
          reads,
          ...(report.emits === undefined ? {} : { emits: report.emits }),
          ...(subscriptions.length === 0 ? {} : { on: subscriptions }),
          ...(report.phases === undefined ? {} : { phases: report.phases }),
          ...(builtin === undefined ? {} : { builtin: builtin.builtin }),
          ...(builtin?.candidate === true ? { candidate: true as const } : {}),
        };
        if (wfDb.open) {
          ctx.db.transaction((tx) => {
            const rec = tx.emit(WorkflowRegistered, regPayload);
            runner.markSynced(rec.id);
            wfDb.upsertVersion(tx.client, regPayload, { recordId: rec.id, seq: rec.seq });
          });
        } else {
          await ctx.emit(WorkflowRegistered, regPayload);
        }
        if (builtin?.candidate === true) return { id, version, description, added: true, rechecked: [] };
        const before = existing?.latest;
        const typesOf = (emitted: readonly EmittedRecord[] | undefined): string[] => (emitted ?? []).map((one) => one.type);
        const sameTypes = before !== undefined && typesOf(before.emits).join() === typesOf(report.emits).join();
        const contractChanged = before !== undefined && before.contract !== report.contract;
        const writes = new Set([...typesOf(before?.emits), ...typesOf(report.emits)]);
        const now = workflowsOf(journal());
        const dependents = new Map<WorkflowId, RegisteredWorkflow>();
        if (contractChanged) for (const one of dependentsOf(now, id)) dependents.set(one.id, one);
        if (contractChanged || !sameTypes) for (const one of readersOf(now, id, writes)) dependents.set(one.id, one);
        const rechecked = await recheckDependents(ctx, id, [...dependents.values()]);
        return { id, version, description, added: true, rechecked };
      };

      api.action(
        action(workflowRegister, {
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const limit = input.limit ?? 10;
            if (input.cursor !== undefined) {
              const { key: [wfId, wfVer, lastIndex] } = decodeCursor(input.cursor, {
                action: "workflow.register",
                keySchema: RegisterCursorKey,
              });
              const receipt = registerReceipts.get(`${wfId}@${wfVer}`);
              if (receipt === undefined) {
                throw new ValidationError("registration cursor expired or unknown: re-run workflow.register");
              }
              const start = lastIndex + 1;
              const remaining = receipt.rechecked.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.register", k: [wfId, wfVer, start + page.length - 1] as const })
                  : undefined;
              return {
                id: receipt.id,
                version: receipt.version,
                description: receipt.description,
                added: receipt.added,
                ...(page.length === 0 ? {} : { rechecked: page }),
                ...(receipt.rechecked.length > page.length ? { recheckedTotal: receipt.rechecked.length } : {}),
                ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              };
            }
            const existing = input.id === undefined ? undefined : workflowOf(input.id);
            if (existing?.builtin !== undefined) {
              throw new RunRefusal(
                "builtin",
                `${existing.id} is the built-in "${existing.builtin.name}" of the plugin "${existing.builtin.plugin}": its versions come with the plugin, a file is not registered under it. Register the file as a workflow of its own`,
              );
            }
            if (existing !== undefined) mayAct(ctx.caller, makerOf(existing), `register a version of the workflow ${existing.id}`);
            const result = await registerScript(ctx, resolveFile(opts.root, input.file), existing);
            registerReceipts.set(`${result.id}@${result.version}`, result);
            const hasMore = result.rechecked.length > limit;
            const page = hasMore ? result.rechecked.slice(0, limit) : result.rechecked;
            const nextCursor =
              hasMore && page.length > 0
                ? encodeCursor({ a: "workflow.register", k: [result.id, result.version, page.length - 1] as const })
                : undefined;
            return {
              id: result.id,
              version: result.version,
              description: result.description,
              added: result.added,
              ...(page.length === 0 ? {} : { rechecked: page }),
              ...(result.rechecked.length > page.length ? { recheckedTotal: result.rechecked.length } : {}),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          },
        }),
      );

      const makerOf = (registered: RegisteredWorkflow): Principal | undefined => {
        const actor = journal().get(registered.record)?.actor;
        return actor?.kind === "client" ? actor.principal : undefined;
      };

      const installationsOfWorkflow = (id: WorkflowId): InstallationId[] =>
        standingInstallations().flatMap((one) => (one.workflow === id ? [one.id] : []));

      api.action(
        action(workflowList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            const limit = input.limit ?? 10;
            const detail = input.detail ?? "summary";
            const filterHash = hashCursorFilter({
              prefix: input.prefix ?? null,
              plugin: input.plugin ?? null,
              broken: input.broken ?? null,
              detail,
            });
            const afterId =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: "workflow.list",
                    filterHash,
                    keySchema: StringCursorKey,
                  }).key;

            const matching = registeredWorkflows()
              .filter(
                (one) =>
                  input.prefix === undefined ||
                  one.id.startsWith(input.prefix) ||
                  one.builtin?.name.startsWith(input.prefix) === true,
              )
              .filter((one) => input.plugin === undefined || one.builtin?.plugin === input.plugin)
              .filter((one) => input.broken === undefined || (one.latest.broken !== undefined) === input.broken)
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

            const total = matching.length;
            const afterCursor = afterId === undefined ? matching : matching.filter((one) => one.id > afterId);
            const hasMore = afterCursor.length > limit;
            const page = hasMore ? afterCursor.slice(0, limit) : afterCursor;
            const last = page.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({ a: "workflow.list", f: filterHash, k: String(last.id) })
                : undefined;

            return {
              items: page.map((one) => {
                const installations = installationsOfWorkflow(one.id);
                const phases =
                  detail === "full" && one.latest.phases !== undefined && one.latest.phases.length > 0
                    ? one.latest.phases.map(({ title }) => ({ title }))
                    : undefined;
                return {
                  id: one.id,
                  description: one.latest.description,
                  version: one.latest.version,
                  ...(one.builtin === undefined ? {} : { builtin: one.builtin }),
                  ...(one.versions.length > 1 ? { versionsCount: one.versions.length } : {}),
                  ...(installations.length > 0 ? { installationsCount: installations.length } : {}),
                  ...(one.latest.candidate ? { candidate: true as const } : {}),
                  ...(one.latest.broken !== undefined ? { broken: true as const } : {}),
                  ...(phases === undefined ? {} : { phases }),
                  ...(detail === "full" && installations.length > 0 ? { installations } : {}),
                };
              }),
              total,
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          },
        }),
      );

      api.action(
        action(workflowGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            const found = workflowOf(input.id);
            const includeSchemas = input.includeSchemas ?? true;
            const limit = input.limit ?? 10;
            const allInstalls = installationsOfWorkflow(found.id);
            const section = input.section ?? (input.allVersions === true ? "versions" : "overview");

            const formatVersion = (one: RegisteredWorkflow["versions"][number]) => {
              const stored = storedEntry(api.home(), found.id, one.version);
              return {
                version: one.version,
                file: one.file,
                ...(stored === undefined ? {} : { stored }),
                ...(one.description === found.latest.description ? {} : { description: one.description }),
                ...(includeSchemas && one.input !== undefined ? { input: one.input } : {}),
                ...(includeSchemas && one.output !== undefined ? { output: one.output } : {}),
                ...(one.uses.length === 0 ? {} : { uses: one.uses }),
                ...(one.calls.length === 0 ? {} : { calls: one.calls }),
                ...(includeSchemas && one.emits !== undefined && one.emits.length > 0 ? { emits: one.emits } : {}),
                ...(one.on !== undefined && one.on.length > 0 ? { on: one.on } : {}),
                ...(one.phases !== undefined && one.phases.length > 0 ? { phases: one.phases } : {}),
                ...(one.broken === undefined ? {} : { broken: one.broken }),
                ...(one.candidate === true ? { candidate: true as const } : {}),
                ...(one.superseded === true ? { superseded: true as const } : {}),
              };
            };

            const defaultVersions = (): RegisteredWorkflow["versions"] => {
              const accepted = found.versions.filter((v) => v.candidate !== true && v.superseded !== true).at(-1);
              const candidate = found.versions.filter((v) => v.candidate === true && v.superseded !== true).at(-1);
              const picked: RegisteredWorkflow["versions"] = [];
              if (accepted !== undefined) picked.push(accepted);
              if (candidate !== undefined && candidate.version !== accepted?.version) picked.push(candidate);
              if (picked.length === 0 && found.versions.length > 0) picked.push(found.versions.at(-1)!);
              return picked;
            };

            if (input.version !== undefined) {
              const exact = found.versions.find((v) => v.version === input.version);
              if (exact === undefined) {
                throw new RunRefusal("unknown-version", `the workflow ${found.id} has no version ${input.version}`);
              }
              return {
                id: found.id,
                description: found.latest.description,
                totalVersions: found.versions.length,
                versions: [formatVersion(exact)],
                ...(allInstalls.length === 0 ? {} : { installations: allInstalls }),
                ...(found.builtin === undefined ? {} : { builtin: found.builtin }),
              };
            }

            if (section === "installations") {
              const filterHash = hashCursorFilter({ id: found.id, section: "installations" });
              const start =
                input.cursor === undefined
                  ? 0
                  : decodeCursor(input.cursor, {
                      action: "workflow.get",
                      filterHash,
                      keySchema: IndexCursorKey,
                    }).key + 1;
              const remaining = allInstalls.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.get", f: filterHash, k: start + page.length - 1 })
                  : undefined;
              return {
                id: found.id,
                description: found.latest.description,
                totalVersions: found.versions.length,
                versions: defaultVersions().map(formatVersion),
                ...(page.length === 0 ? {} : { installations: page }),
                totalInstallations: allInstalls.length,
                ...(found.builtin === undefined ? {} : { builtin: found.builtin }),
                ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              };
            }

            if (section === "versions") {
              const filterHash = hashCursorFilter({ id: found.id, section: "versions", includeSchemas });
              const start =
                input.cursor === undefined
                  ? 0
                  : decodeCursor(input.cursor, {
                      action: "workflow.get",
                      filterHash,
                      keySchema: IndexCursorKey,
                    }).key + 1;
              const newestFirst = found.versions.toReversed();
              const remaining = newestFirst.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.get", f: filterHash, k: start + page.length - 1 })
                  : undefined;
              return {
                id: found.id,
                description: found.latest.description,
                totalVersions: found.versions.length,
                versions: page.map(formatVersion),
                ...(allInstalls.length === 0 ? {} : { installations: allInstalls }),
                ...(found.builtin === undefined ? {} : { builtin: found.builtin }),
                ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              };
            }

            // Default `"overview"`: only latest accepted + active candidate (1-2 entries), never hashing superseded versions on disk.
            return {
              id: found.id,
              description: found.latest.description,
              totalVersions: found.versions.length,
              versions: defaultVersions().map(formatVersion),
              ...(allInstalls.length === 0 ? {} : { installations: allInstalls }),
              ...(found.builtin === undefined ? {} : { builtin: found.builtin }),
            };
          },
        }),
      );

      // --- built-in workflows & runner service ----------------------------------------------

      const BUILTINS_HANDLER = "builtins";

      const wantedBuiltins = (): WantedBuiltin[] => {
        const wanted: WantedBuiltin[] = [];
        for (const { plugin: by, value } of api.offers(BUILTIN_WORKFLOW)) {
          if (wanted.some((one) => one.plugin === by && one.name === value.name)) {
            throw new Error(`the plugin "${by}" offers two built-in workflows named "${value.name}": a name names one`);
          }
          const version = versionOf(value.file);
          if (version === undefined) throw new Error(`the built-in workflow "${value.name}" of "${by}" has no script at "${value.file}"`);
          wanted.push(
            WantedBuiltin.parse({
              plugin: by,
              name: value.name,
              file: value.file,
              description: value.description,
              version,
              ...(value.gated === true ? { gated: true } : {}),
              ...(value.suite === true ? { suite: true } : {}),
            }),
          );
        }
        return wanted;
      };

      const sameBuiltin = (one: Builtin | undefined, other: Builtin): boolean => one?.plugin === other.plugin && one.name === other.name;

      const isCurrent = (one: Installation, registered: RegisteredWorkflow, item: Builtin): boolean =>
        sameBuiltin(one.builtin, item) &&
        one.workflow === registered.id &&
        one.version === registered.latest.version &&
        one.description === registered.latest.description;

      const installable = (registered: RegisteredWorkflow): boolean => registered.latest.candidate !== true && (registered.latest.on?.length ?? 0) > 0;

      const isRegistered = (registered: RegisteredWorkflow, item: WantedBuiltin): boolean => {
        if (item.gated !== true) {
          return registered.latest.candidate !== true && registered.latest.version === item.version && registered.latest.description === item.description;
        }
        return registered.versions.some((one) => one.version === item.version);
      };

      const builtinsSettled = (reader: JournalReader, wanted: readonly WantedBuiltin[]): boolean => {
        const workflows = workflowsOf(reader);
        const stands = standing(reader).filter((one) => one.builtin !== undefined);
        let installed = 0;
        const each = wanted.every((item) => {
          const registered = builtinOf(workflows, item);
          if (registered === undefined || !isRegistered(registered, item)) return false;
          if (!installable(registered)) return !stands.some((one) => sameBuiltin(one.builtin, item));
          installed += 1;
          return stands.some((one) => isCurrent(one, registered, item));
        });
        return each && stands.length === installed;
      };

      api.service((ctx) => {
        hostClock = ctx;
        const scripts = scriptPackages();
        for (const problem of scripts.refused) console.error(`niwa: ${problem}`);
        linkOfferedPackages(api.home(), scripts.packages);

        // Start native WorkflowRunner (folds RunStore, subscribes onCommit, re-arms waits with 0 spawns).
        const stopRunner = runner.start(ctx);

        void (async () => {
          const wanted = wantedBuiltins();
          const reader = journal();
          const current = builtinOfferOf(reader);
          if (stableJson(wanted) !== stableJson(current?.data.items ?? []) || !builtinsSettled(reader, wanted)) {
            await ctx.emit(BuiltinsWanted, { items: wanted });
          }
        })().catch((error: unknown) => {
          console.error(`niwa: the built-in workflows could not be installed: ${error instanceof Error ? error.message : String(error)}`);
        });

        return async () => {
          await stopRunner();
          for (const stop of deadlineTimers.values()) stop();
          deadlineTimers.clear();
          hostClock = undefined;
        };
      });

      const installBuiltin = async (ctx: ActionContext, registered: RegisteredWorkflow, builtin: Builtin): Promise<{ installation?: string }> => {
        const stands = standing(journal()).filter((one) => sameBuiltin(one.builtin, builtin));
        const current = installable(registered) ? stands.find((one) => isCurrent(one, registered, builtin)) : undefined;
        for (const stale of stands) if (stale !== current) await uninstallOne(ctx, stale.id, "replaced by another version of the built-in");
        if (!installable(registered)) return {};
        if (current !== undefined) return { installation: current.id };
        const installed = await installScript(ctx, { registered, description: registered.latest.description, builtin });
        return { installation: installed.id };
      };

      const builtinSync = action("workflow.builtin.sync", {
        description: "Register a built-in workflow from the file its plugin ships and install it at its latest version. For the workflow module itself, when the host starts.",
        input: WantedBuiltin,
        output: BuiltinSynced,
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        internal: true,
        run: async (item, ctx) => {
          const caller = ctx.caller;
          if (caller.kind !== "handler" || String(caller.handler) !== `workflow/${BUILTINS_HANDLER}`) {
            throw new DeniedError("only the workflow module installs its built-ins");
          }
          const builtin: Builtin = { plugin: item.plugin, name: item.name };
          const existing = builtinOf(workflowsOf(journal()), builtin);
          const id =
            item.gated === true && existing !== undefined && isRegistered(existing, item)
              ? existing.id
              : (await registerScript(ctx, item.file, existing, { builtin, description: item.description, ...(item.gated === true ? { candidate: true as const } : {}) })).id;
          return { workflow: id, ...(await installBuiltin(ctx, workflowOf(id), builtin)) };
        },
      });
      api.action(builtinSync);

      const builtinRetire = action("workflow.builtin.retire", {
        description: "Uninstall the built-in workflows no plugin offers any more. For the workflow module itself, when the host starts.",
        input: BuiltinRetireInput,
        output: BuiltinRetired,
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        internal: true,
        run: async ({ keep }, ctx) => {
          const caller = ctx.caller;
          if (caller.kind !== "handler" || String(caller.handler) !== `workflow/${BUILTINS_HANDLER}`) {
            throw new DeniedError("only the workflow module uninstalls its built-ins");
          }
          const gone = standing(journal()).filter((one) => one.builtin !== undefined && !keep.some((kept) => sameBuiltin(one.builtin, kept)));
          for (const one of gone) await uninstallOne(ctx, one.id, "its plugin no longer offers it");
          return { uninstalled: gone.map((one) => one.id) };
        },
      });
      api.action(builtinRetire);

      api.action(
        action(workflowBuiltinTrial, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          async run(input, ctx) {
            const { run, plugin: pluginName } = trialRun(ctx.caller);
            const limit = input.limit ?? 10;
            const filterHash = hashCursorFilter({ run });
            const start =
              input.cursor === undefined
                ? 0
                : decodeCursor(input.cursor, {
                    action: "workflow.builtin.trial",
                    filterHash,
                    keySchema: IndexCursorKey,
                  }).key + 1;

            const paginateTrial = (allEntries: readonly z.output<typeof TrialVersion>[]) => {
              const remaining = allEntries.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.builtin.trial", f: filterHash, k: start + page.length - 1 })
                  : undefined;
              return {
                entries: page,
                total: allEntries.length,
                ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              };
            };

            const existing = trialOf(run);
            if (existing !== undefined) return paginateTrial(existing.entries);
            if (input.cursor !== undefined) {
              throw new ValidationError("no stored built-in trial receipt exists for this cursor");
            }
            const reader = journal();
            const offer = builtinOfferOf(reader);
            if (offer === undefined) throw new RunRefusal("no-builtin-offer", "the built-in offer is not recorded yet");
            const workflows = workflowsOf(reader);
            const entries = offer.data.items
              .filter((item) => item.plugin === pluginName && item.gated === true)
              .map((item) => {
                const registered = builtinOf(workflows, item);
                const offeredVersion = registered?.versions.find((one) => one.version === item.version);
                if (registered === undefined || offeredVersion === undefined) {
                  throw new RunRefusal("pending-builtin", `the offered version of ${item.name} is still registering`);
                }
                const selected = offeredVersion.candidate === true ? offeredVersion : registered.latest;
                if (selected.superseded === true || (selected.candidate === true && selected !== offeredVersion)) {
                  throw new RunRefusal("superseded-builtin", `the offered version of ${item.name} has already been superseded`);
                }
                return {
                  name: item.name,
                  workflow: registered.id,
                  version: selected.version,
                  revision: selected.revision,
                  ...(selected.candidate === true ? { candidate: true as const } : {}),
                };
              });
            try {
              await ctx.emit(BuiltinTrial, { run, plugin: pluginName, offer: offer.id, entries });
              return paginateTrial(entries);
            } catch (error) {
              if (!(error instanceof RecordRefused) || error.code !== "builtin-trial-exists") throw error;
              return paginateTrial(trialOf(run)!.entries);
            }
          },
        }),
      );

      api.action(
        action(workflowBuiltinPromote, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          async run(input, ctx) {
            const { run, plugin: pluginName } = trialRun(ctx.caller);
            const limit = input.limit ?? 10;
            const filterHash = hashCursorFilter({ run });
            const start =
              input.cursor === undefined
                ? 0
                : decodeCursor(input.cursor, {
                    action: "workflow.builtin.promote",
                    filterHash,
                    keySchema: IndexCursorKey,
                  }).key + 1;

            const paginatePromote = (
              status: "promoted" | "stale",
              allVersions: readonly { workflow: WorkflowId; version: WorkflowVersion }[],
            ) => {
              const remaining = allVersions.slice(start);
              const hasMore = remaining.length > limit;
              const page = hasMore ? remaining.slice(0, limit) : remaining;
              const nextCursor =
                hasMore && page.length > 0
                  ? encodeCursor({ a: "workflow.builtin.promote", f: filterHash, k: start + page.length - 1 })
                  : undefined;
              return {
                status,
                run,
                versions: page,
                total: allVersions.length,
                ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              };
            };

            const reader = journal();
            const previous = reader.find({ type: BuiltinPromoted.name, field: "run", equals: run }).at(-1);
            if (previous !== undefined) {
              return paginatePromote("promoted", BuiltinPromoted.schema.parse(previous.data).versions);
            }
            if (input.cursor !== undefined) {
              throw new ValidationError("no stored built-in promotion receipt exists for this cursor");
            }
            const trial = trialOf(run);
            if (trial === undefined || trial.plugin !== pluginName) throw new RunRefusal("no-builtin-trial", "the suite has not pinned an offered set");
            const versions = trial.entries.filter((entry) => entry.candidate === true).map(({ workflow: wf, version }) => ({ workflow: wf, version }));
            if (versions.length === 0) return paginatePromote("promoted", versions);
            const offer = builtinOfferOf(reader);
            if (offer?.id !== trial.offer) return paginatePromote("stale", []);
            try {
              await ctx.emitAll([
                { type: BuiltinPromoted, data: { ...trial, versions } },
                { type: BuiltinsWanted, data: offer.data },
              ]);
            } catch (error) {
              if (!(error instanceof RecordRefused) || error.code !== "stale-builtin-trial") throw error;
              const completed = journal().find({ type: BuiltinPromoted.name, field: "run", equals: run }).at(-1);
              if (completed !== undefined) {
                return paginatePromote("promoted", BuiltinPromoted.schema.parse(completed.data).versions);
              }
              return paginatePromote("stale", []);
            }
            return paginatePromote("promoted", versions);
          },
        }),
      );

      api.on(BuiltinsWanted, { id: BUILTINS_HANDLER }, async (data, ctx) => {
        await ctx.call(builtinRetire, { keep: data.items.map(({ plugin: p, name }) => ({ plugin: p, name })) });
        await Promise.all(data.items.map((item) => ctx.call(builtinSync, item)));
      });

      // --- dynamic `flow.<id>` catalog ------------------------------------------------------

      const flows = new Map<string, Action<any, any>>();
      const flowOf = (registered: RegisteredWorkflow): Action<any, any> => {
        const key = `${registered.id}@${registered.latest.version}@${registered.latest.broken ?? ""}`;
        const made = flows.get(key);
        if (made !== undefined) return made;
        const latest = registered.latest;
        const flow = action(flowActionName(registered.id), {
          description: `Run workflow ${registered.id} to completion: ${latest.description}.${latest.broken === undefined ? "" : ` Broken: ${latest.broken}.`}`,
          input: latest.input === undefined ? z.object({}) : schemaOf(latest.input),
          output: latest.output === undefined ? z.null() : schemaOf(latest.output),
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: async (input: unknown, ctx: ActionContext) => {
            const current = workflowOf(registered.id);
            const caller = ctx.caller.kind === "client" && ctx.caller.principal?.kind === "run" ? runIdOfPrincipal(ctx.caller.principal.id) : undefined;
            const parent = caller === undefined ? undefined : { run: caller, step: String(ctx.operationId) };
            const args = current.latest.input === undefined ? undefined : input;
            let run = await requestRun(actionRequestCtx(ctx), {
              ...registeredTarget(current, undefined, ctx.caller),
              args,
              ...(parent === undefined ? {} : { parent }),
            });
            // Direct callers outside WorkflowRunner wait reactively via `untilCommit` (following superseded revisions).
            for (;;) {
              ctx.signal?.throwIfAborted();
              run = syncedStore().followSuperseded(run);
              const status = statusOf(journal(), run, syncedStore());
              if (settled(status, false)) {
                const outcome = status.outcome;
                if (outcome?.status === "superseded") {
                  run = outcome.by;
                  continue;
                }
                if (outcome?.status === "done") return outcome.result;
                if (outcome?.status === "failed") throw new RunRefusal("flow-failed", `the run ${run} of ${registered.id} failed: ${outcome.error.message}`);
                if (outcome?.status === "cancelled") throw new RunRefusal("flow-cancelled", `the run ${run} of ${registered.id} was cancelled`);
                throw new RunRefusal("flow-paused", `the run ${run} of ${registered.id} paused: ${status.reason ?? "a decision is needed"}. Answer it with workflow.resume`);
              }
              await api.untilCommit(DEFAULT_WAIT_MS, ctx.signal);
            }
          },
        });
        flows.set(key, flow);
        return flow;
      };
      api.catalog(() => (api.journal?.() === undefined ? [] : registeredWorkflows().map(flowOf)));
    },
    { version: "1", summary: "Run, inspect, check, and manage durable workflows", skill: "niwa-workflows" },
  );
}

// --- errors & pure helpers ----------------------------------------------------------------

/** A run cannot do what was asked of it, and the caller is told why. */
export class RunRefusal extends Error {
  override name = "RunRefusal";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function filledUses(uses: readonly string[], args: unknown): string[] {
  return uses.filter(isUse).map((use) => {
    if (!isRuleTemplate(use)) return use;
    try {
      return fillRule(use, args);
    } catch (error) {
      throw new RunRefusal("uses-template", `uses "${use}" cannot be filled from the input: ${(error as Error).message}`);
    }
  });
}

export class UsesRefused extends RunRefusal {
  override name = "UsesRefused";
  readonly refused: readonly string[];

  constructor(refused: readonly string[], who = "a script") {
    super(
      "wider-than-caller",
      `${who} cannot have more than whoever starts it: ${refused.join(", ")} ${refused.length === 1 ? "is" : "are"} not held`,
    );
    this.refused = refused;
  }
}

export class ScriptCheckFailed extends RunRefusal {
  override name = "ScriptCheckFailed";
  readonly errors: readonly CheckError[];

  constructor(errors: readonly CheckError[]) {
    super(
      "script-check-failed",
      `the script does not pass its check (the script was not run):\n${errors.map((e) => `${e.file}:${String(e.line)}:${String(e.column)} ${e.code} ${e.message}`).join("\n")}`,
    );
    this.errors = errors;
  }
}

export class InputInvalid extends RunRefusal {
  override name = "InputInvalid";
  readonly issues: readonly Issue[];

  constructor(issues: readonly Issue[]) {
    super(
      "input-invalid",
      `the arguments do not pass the input of the script:\n${issues.map((issue) => `${issue.path === "" ? "(input)" : issue.path}: ${issue.message}`).join("\n")}`,
    );
    this.issues = issues;
  }
}

function schemaOf(schema: JsonSchemaValue): z.ZodType {
  return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
}

function issuesOf(schema: JsonSchemaValue, value: unknown): Issue[] {
  const parsed = schemaOf(schema).safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
}

function inputIssues(input: JsonSchemaValue | undefined, startsOnRecords: boolean, args: unknown): Issue[] {
  if (startsOnRecords) return [];
  if (input === undefined) return args === null || args === undefined ? [] : [{ path: "", message: "this script takes no input" }];
  return issuesOf(input, args ?? {});
}

function outcomeOf(output: Described["output"], returned: unknown): RunOutcome {
  const result = z.json().parse(returned ?? null);
  const issues = output === undefined ? (result === null ? [] : [{ path: "", message: "the script declares no output, and returned a value" }]) : issuesOf(output, result);
  if (issues.length === 0) return { status: "done", result };
  const message = `the result does not pass the output of the script: ${issues.map((issue) => `${issue.path === "" ? "(result)" : issue.path}: ${issue.message}`).join("; ")}`;
  return { status: "failed", error: { code: "output-invalid", message, issues } };
}

function resolveFile(root: string | undefined, file: string): string {
  return root === undefined || file.startsWith("/") ? file : `${root.replace(/\/$/, "")}/${file}`;
}

function factsFromState(state: RunRecordState): RunFacts {
  const src = state.started ?? state.requested;
  return {
    file: src.file,
    args: src.args ?? null,
    ...(src.label === undefined ? {} : { label: src.label }),
    ...(src.hash === undefined ? {} : { hash: src.hash }),
    ...(src.contract === undefined ? {} : { contract: src.contract }),
    ...(src.box === true ? { box: true } : {}),
    ...(src.workflow === undefined ? {} : { workflow: src.workflow }),
    ...(src.version === undefined ? {} : { version: src.version }),
    ...(src.installation === undefined ? {} : { installation: src.installation }),
    ...(src.directory === undefined ? {} : { directory: src.directory }),
    ...(src.parent === undefined ? {} : { parent: src.parent }),
    ...(src.concurrency === undefined ? {} : { concurrency: src.concurrency }),
    ...(src.limits === undefined ? {} : { limits: src.limits }),
    ...(src.allow === undefined ? {} : { allow: src.allow }),
  };
}

function runsIssuedOf(journal: JournalReader): IssuedId[] {
  const issued = new Map<string, IssuedId>();
  for (const row of journal.find({ type: RunRequested.name })) {
    const run = RunRequested.schema.parse(row.data).run;
    if (!issued.has(run)) issued.set(run, { id: run, seed: row.id });
  }
  return [...issued.values()];
}

function initialRunGrantOf(journal: JournalReader, run: string): z.infer<typeof AccessGranted.schema> | undefined {
  for (const row of journal.find({ type: CORE_TYPES.accessGranted, field: "principal.id", equals: run })) {
    const granted = AccessGranted.schema.parse(row.data);
    if (granted.principal.kind === "run") return granted;
  }
  return undefined;
}

function ownerOfRun(journal: JournalReader, run: string): Principal | undefined {
  return runStoreOf(journal).starterOf(run) ?? initialRunGrantOf(journal, run)?.parent?.principal;
}

function mayAct(caller: Caller, started: Principal | undefined, what: string): void {
  if (!isOwnerOrStarter(caller, started)) throw new DeniedError(`only the owner or whoever made it may ${what}`);
}

function earliest(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b);
}

function fromMatchesRecordedRun(state: RunRecordState, from: string): boolean {
  if (state.reachedPhases.has(from)) return true;
  for (const phase of state.stepPhases.values()) {
    if (phase === from) return true;
  }
  for (const [key, step] of state.steps) {
    if (!key.includes("~") && fromMatchesKey(key, from)) return true;
    if (step.branch !== undefined && keyUnder(step.branch, from)) return true;
    if (step.phase === from) return true;
  }
  for (const scope of state.openedScopes.keys()) {
    if (keyUnder(scope, from)) return true;
  }
  for (const [scope, settled] of state.settledBranches) {
    for (const entry of settled) {
      if (keyUnder(`${scope}.${entry.key}`, from)) return true;
    }
  }
  for (const branch of state.branchPhases.keys()) {
    if (branch !== "" && keyUnder(branch, from)) return true;
  }
  return false;
}

function timerNameFromRecordData(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const timer = (data as { timer?: unknown }).timer;
  return typeof timer === "string" && timer.length > 0 ? timer : undefined;
}

/**
 * Extract the triggering timer name (`timer.fired` -> `data.timer`) for a workflow run,
 * inspecting the run's trigger payload (`args: { id, type: "timer.fired", data: { timer } }`),
 * the referenced/cause journal record, and `continuedFrom` / `resumedFrom` ancestors.
 */
function triggerTimerOf(reader: JournalReader, store: RunStore, initial: RunRecordState | undefined): string | undefined {
  const visited = new Set<string>();
  for (let current = initial; current !== undefined && !visited.has(current.run); ) {
    visited.add(current.run);
    const args = current.requested.args;
    if (typeof args === "object" && args !== null && !Array.isArray(args)) {
      const rec = args as { id?: unknown; type?: unknown; data?: unknown };
      if (rec.type === "timer.fired") {
        const direct = timerNameFromRecordData(rec.data);
        if (direct !== undefined) return direct;
      }
      if (typeof rec.id === "string" && rec.id.length > 0) {
        const row = reader.get(recordId(rec.id));
        if (row?.type === "timer.fired") {
          const fromRow = timerNameFromRecordData(row.data);
          if (fromRow !== undefined) return fromRow;
        }
      }
    }
    const reqRow = reader.get(current.requestedRecordId);
    if (reqRow?.cause !== null && reqRow?.cause !== undefined) {
      const causeRow = reader.get(reqRow.cause);
      if (causeRow?.type === "timer.fired") {
        const fromCause = timerNameFromRecordData(causeRow.data);
        if (fromCause !== undefined) return fromCause;
      }
    }
    const prior = current.requested.continuedFrom ?? current.requested.resumedFrom;
    current = prior === undefined ? undefined : store.get(prior);
  }
  return undefined;
}

function depthOf(store: RunStore, run: string): number {
  let depth = 0;
  for (let at = store.parentOf(run); at !== undefined && depth < 1_000; at = store.parentOf(at)) depth += 1;
  return depth;
}

/**
 * Detect subscription reentry across native workflow runs: walk `cause`, `links`, and
 * `RunRequested` (`installation` / trigger record / `parent` / `resumedFrom`) to check whether
 * `triggerId` was caused (directly or transitively) by a run of `installationId`.
 */
function causedByInstallation(journal: JournalReader, triggerId: string, installationId: InstallationId): boolean {
  const queue: string[] = [triggerId];
  const visited = new Set<string>();
  const store = runStoreOf(journal);

  while (queue.length > 0 && visited.size < 256) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const row = journal.get(recordId(id));
    if (row === undefined) continue;
    if (row.cause !== null) queue.push(String(row.cause));
    if (row.actor.kind === "client" && row.actor.principal?.kind === "run") {
      const actorRec = store.get(row.actor.principal.id)?.requestedRecordId;
      if (actorRec !== undefined) queue.push(String(actorRec));
    }
    const emittedByRun = String(row.id).match(/^(run-[^/]+)\/emit\//)?.[1];
    if (emittedByRun !== undefined) {
      const emitRec = store.get(emittedByRun)?.requestedRecordId;
      if (emitRec !== undefined) queue.push(String(emitRec));
    }
    if (row.type === RunRequested.name) {
      const parsed = RunRequested.schema.safeParse(row.data);
      if (parsed.success) {
        if (parsed.data.installation === installationId) return true;
        const triggerRecId = (parsed.data.args as { id?: unknown } | null)?.id;
        if (parsed.data.installation !== undefined && typeof triggerRecId === "string") {
          queue.push(triggerRecId);
        }
        if (parsed.data.parent !== undefined) {
          const parentRec = store.get(parsed.data.parent.run)?.requestedRecordId;
          if (parentRec !== undefined) queue.push(String(parentRec));
        }
        if (parsed.data.resumedFrom !== undefined) {
          const prevRec = store.get(parsed.data.resumedFrom)?.requestedRecordId;
          if (prevRec !== undefined) queue.push(String(prevRec));
        }
      }
    }
  }
  return false;
}

export {
  Builtin,
  BuiltinPromoted,
  BuiltinTrial,
  BuiltinsWanted,
  InstallationId,
  PhaseEntered,
  PhaseLeft,
  RunContinued,
  RunFinished,
  RunHoldRequested,
  RunId,
  RunLog,
  RunOutcome,
  RunPauseRequested,
  RunPaused,
  RunRequested,
  RunStarted,
  RunSuperseded,
  StepOutcomeSchema,
  StepPhase,
  StepResolved,
  StepResource,
  StepReused,
  StepSettled,
  StepStarted,
  StepWaitSpec,
  StepsStopped,
  Subscription,
  SubscriptionInstalled,
  SubscriptionUninstalled,
  TrialVersion,
  WORKFLOW_TYPES,
  WorkflowId,
  WorkflowRechecked,
  WorkflowRegistered,
  WorkflowVersion,
} from "./records.ts";
export { installationsOf, profileOf, standing, standingAt } from "./subscriptions.ts";
export type { Installation } from "./subscriptions.ts";
export { versionOf, workflowsOf } from "./registry.ts";
export { InFlight, RunHold, RunStatus } from "./status.ts";
export type { RevisionReport } from "./revise.ts";

export { durationMs } from "./language.ts";
export type { ActionGroup, CallOptions, Duration, ScriptApi, TimedOut } from "@niwa-labs/script";
export { sessionAgent } from "./agent.ts";
export type { HarnessLaunch } from "./agent.ts";
export {
  workflowBuiltinPromote,
  workflowBuiltinTrial,
  workflowCancel,
  workflowCheck,
  workflowContinue,
  workflowExtend,
  workflowGet,
  workflowGuide,
  workflowInspect,
  workflowInstall,
  workflowInstallationGet,
  workflowInstallationList,
  workflowList,
  workflowPause,
  workflowRegister,
  workflowResume,
  workflowRevise,
  workflowRuns,
  workflowStart,
  workflowStop,
  workflowUninstall,
  workflowWait,
} from "./actions.ts";
export { WorkflowInspection, WorkflowStep } from "./inspect.ts";
export { Measures, StatsFold, StatsInput, StatsOutput, UsageTotalsSchema, VersionStats, workflowStats } from "./stats.ts";
export type { UsageTotals } from "./stats.ts";
export type { CheckError, CheckReport, UserScriptPolicy } from "./check.ts";
export { RunStore, runStoreOf } from "./run-store.ts";
export type { RunRecordState, StepAttemptState } from "./run-store.ts";
export {
  WORKFLOW_MIGRATIONS,
  WorkflowDb,
  parentBranchOf,
  waitRowId,
  workflowBranchesTable,
  workflowInstallationsTable,
  workflowRunsTable,
  workflowStepsTable,
  workflowVersionsTable,
  workflowWaitsTable,
} from "./db.ts";
export type {
  WorkflowBranchRow,
  WorkflowInstallationRow,
  WorkflowRunRow,
  WorkflowRunStatusValue,
  WorkflowStepRow,
  WorkflowVersionRow,
  WorkflowWaitRow,
} from "./db.ts";
export {
  createWorkflowSurface,
  isOwnerOrStarter,
  workflowRequestDecisionKey,
  workflowRunDecisionKey,
  workflowUiModule,
} from "./surface.ts";
export type {
  WorkflowPhaseSnapshot,
  WorkflowRunSafeRow,
  WorkflowRunSurfaceRow,
  WorkflowSurfaceDeps,
  WorkflowWaitKind,
  WorkflowWaitSafeRow,
  WorkflowWaitSurfaceRow,
} from "./surface.ts";
