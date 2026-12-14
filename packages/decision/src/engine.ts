/**
 * Decision execution plane: opaque `bind()`, `decision()` plugin factory,
 * per-engine concurrency pool (zero queue -> `busy`), single shared batch
 * deadline, sliding circuit breaker with generation guard, binary image
 * verification, exact probability mathematics, and atomic result assembly.
 */

import { createHash } from "node:crypto";
import { action } from "@niwa-labs/core";
import type { ActionContext } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin, PluginApi } from "@niwa-labs/plugin";

import { createAbortError, isAbortError, validateEngineConfig } from "./http.ts";
import { serializeDecisionState } from "./json.ts";
import { PROBABILITY_EPSILON } from "./records.ts";
import type {
  Answer,
  Answers,
  Bad,
  Branch,
  DecisionName,
  Evidence,
  Failure,
  Good,
  ImageRef,
  Input,
  Meta,
  Provider,
  Question,
  Questions,
  Result,
  Spec,
  Timing,
} from "./records.ts";

export type EngineConfig = Readonly<{
  id: string;
  model: string;
  revision: string;
  maxInFlight: number;
  timeoutMs: number;
  maxStateBytes: number;
  contextTokens: number;
}>;

export type Batch = Readonly<{
  name: DecisionName;
  specHash: string;
  stateJson: string;
  images: readonly Readonly<{ mime: ImageRef["mime"]; bytes: Uint8Array }>[];
  questions: readonly Readonly<{ key: string; question: Question }>[];
}>;

export type Observation =
  | {
      readonly kind: "distribution";
      readonly probabilities: Readonly<Record<string, number>>;
      readonly diag: Good;
    }
  | { readonly kind: "abstain"; readonly diag: Bad };

export type Observations = { readonly requests: number; readonly timing?: Timing } & (
  | { readonly kind: "request_error"; readonly diag: Bad }
  | {
      readonly kind: "branches";
      readonly items: readonly { readonly key: string; readonly observation: Observation }[];
    }
);

export interface Engine {
  readonly config: EngineConfig;
  readonly provider: Provider;
  readonly dispatch: Meta["dispatch"];
  readonly capabilities: Readonly<{
    types: readonly Question["type"][];
    images: boolean;
    maxOptions: number;
    maxQuestions: number;
  }>;
  evaluate(batch: Batch, signal: AbortSignal): Promise<Observations>;
}

export type Endpoint = EngineConfig & {
  readonly baseUrl: string;
  readonly credential?: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
};

export interface SystemOneCodec {
  readonly dialect: string;
  readonly capabilities: Engine["capabilities"];
  encode(batch: Batch): unknown;
  decode(body: unknown, batch: Batch, timing: Timing): Observations;
}

export type ImageResolver = (ref: ImageRef, signal: AbortSignal) => Promise<Uint8Array>;

export interface DecisionPluginOptions {
  readonly bindings: readonly Binding[];
  readonly resolveImage?: ImageResolver;
  /** Optional wall-clock override (ms since epoch) used by the circuit breaker. Default: `Date.now`. */
  readonly now?: () => number;
}

const bound: unique symbol = Symbol("niwa.decision.bound");
const bindingInternal: unique symbol = Symbol("niwa.decision.bindingInternal");

export type Binding = {
  readonly [bound]: true;
  readonly name: DecisionName;
};

interface InternalBinding extends Binding {
  readonly [bindingInternal]: {
    readonly engine: Engine;
    readonly install: (api: PluginApi, runtime: EngineRuntime, resolveImage?: ImageResolver) => void;
  };
}

const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;

const MAX_IMAGES_PER_BATCH = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_PIXELS = 4096 * 4096;

const SYSTEMIC_BREAKER_CODES: ReadonlySet<Failure> = new Set<Failure>([
  "transport",
  "timeout",
  "unavailable",
  "deadline_exhausted",
]);

class DeadlineExceededError extends Error {
  override name = "DeadlineExceededError";
  constructor(timeoutMs: number) {
    super(`decision deadline exceeded after ${String(timeoutMs)} ms`);
  }
}

type BreakerState = "closed" | "open" | "half_open";

interface SlotLease {
  readonly generation: number;
  readonly isHalfOpenProbe: boolean;
  readonly previousOpenedAt: number;
}

class EngineRuntime {
  private inFlight = 0;
  private breakerState: BreakerState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private generation = 0;
  private probeInFlight = false;

  constructor(
    readonly engine: Engine,
    private readonly now: () => number,
  ) {}

  acquire(): { readonly ok: true; readonly lease: SlotLease } | { readonly ok: false; readonly code: "busy" | "circuit_open" } {
    const currentNow = this.now();
    let enteringHalfOpen = false;

    if (this.breakerState === "open") {
      if (currentNow - this.openedAt < BREAKER_COOLDOWN_MS) {
        return { ok: false, code: "circuit_open" };
      }
      enteringHalfOpen = true;
    } else if (this.breakerState === "half_open") {
      if (this.probeInFlight) {
        return { ok: false, code: "circuit_open" };
      }
      enteringHalfOpen = true;
    }

    if (this.inFlight >= this.engine.config.maxInFlight) {
      return { ok: false, code: "busy" };
    }

    const previousOpenedAt = this.openedAt;
    if (enteringHalfOpen) {
      this.breakerState = "half_open";
      this.probeInFlight = true;
    }
    this.inFlight += 1;

    return {
      ok: true,
      lease: {
        generation: this.generation,
        isHalfOpenProbe: enteringHalfOpen,
        previousOpenedAt,
      },
    };
  }

  release(
    lease: SlotLease,
    outcome:
      | { readonly kind: "scored" }
      | { readonly kind: "branch_local_abstain" }
      | { readonly kind: "systemic_failure" }
      | { readonly kind: "pre_network_abstain" }
      | { readonly kind: "cancelled" },
  ): void {
    this.inFlight = Math.max(0, this.inFlight - 1);

    if (lease.isHalfOpenProbe) {
      this.probeInFlight = false;
      if (outcome.kind === "scored") {
        // Generation guard: only close if no newer open event superseded this probe.
        if (this.breakerState === "half_open" && this.generation === lease.generation) {
          this.breakerState = "closed";
          this.consecutiveFailures = 0;
        }
        return;
      }
      if (outcome.kind === "pre_network_abstain" || outcome.kind === "cancelled") {
        // Request never exercised the endpoint: restore open state with original openedAt
        // so the next eligible request can perform the single half-open probe.
        if (this.breakerState === "half_open" && this.generation === lease.generation) {
          this.breakerState = "open";
          this.openedAt = lease.previousOpenedAt;
        }
        return;
      }
      // Failed half-open probe (systemic or branch-local inference failure): reopen for a full cooldown.
      this.breakerState = "open";
      this.openedAt = this.now();
      this.generation += 1;
      this.consecutiveFailures = BREAKER_FAILURE_THRESHOLD;
      return;
    }

    if (outcome.kind === "pre_network_abstain" || outcome.kind === "cancelled") {
      return;
    }

    if (outcome.kind === "systemic_failure") {
      if (this.breakerState === "closed") {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
          this.breakerState = "open";
          this.openedAt = this.now();
          this.generation += 1;
        }
      }
      return;
    }

    // Completed logical inference (`scored` or `branch_local_abstain` with healthy transport):
    // Generation guard prevents a stale late response from an earlier generation from
    // resetting or closing a circuit opened by newer failures.
    if (this.breakerState === "closed" && this.generation === lease.generation) {
      this.consecutiveFailures = 0;
    }
  }
}

function isSystemicBad(bad: Bad): boolean {
  if (SYSTEMIC_BREAKER_CODES.has(bad.code)) return true;
  if (bad.httpStatus === 429) return true;
  if (bad.httpStatus !== undefined && bad.httpStatus >= 500 && bad.httpStatus !== 501) return true;
  return false;
}

function parsePngDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  // IHDR chunk must immediately follow PNG signature with length 13.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLen = view.getUint32(8, false);
  if (
    ihdrLen !== 13 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return { width, height };
}

function parseJpegDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;

    // Standalone markers without length payload (RST0..RST7, SOI, EOI, TEM).
    if (marker === 0xd9 || marker === 0xda) return null; // EOI or SOS before SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;

    if (offset + 2 > bytes.byteLength) return null;
    const segLen = view.getUint16(offset, false);
    if (segLen < 2 || offset + segLen > bytes.byteLength) return null;

    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      if (segLen < 7) return null;
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

async function resolveAndVerifyImages(
  refs: readonly ImageRef[],
  engine: Engine,
  resolveImage: ImageResolver | undefined,
  signal: AbortSignal,
  parentSignal: AbortSignal | undefined,
  startedAt: number,
): Promise<
  | { readonly ok: true; readonly images: readonly Readonly<{ mime: ImageRef["mime"]; bytes: Uint8Array }>[] }
  | { readonly ok: false; readonly diag: Bad }
> {
  if (refs.length === 0) return { ok: true, images: [] };

  if (!engine.capabilities.images) {
    return {
      ok: false,
      diag: { code: "unsupported", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
    };
  }
  if (resolveImage === undefined) {
    return {
      ok: false,
      diag: { code: "invalid_media", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
    };
  }
  if (refs.length > MAX_IMAGES_PER_BATCH) {
    return {
      ok: false,
      diag: { code: "invalid_media", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
    };
  }

  const resolved: Readonly<{ mime: ImageRef["mime"]; bytes: Uint8Array }>[] = [];
  for (const ref of refs) {
    if (ref.size <= 0 || ref.size > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        diag: {
          code: "invalid_media",
          ms: Math.max(0, Math.round(performance.now() - startedAt)),
          totalBytes: ref.size,
          limitBytes: MAX_IMAGE_BYTES,
        },
      };
    }

    let bytes: Uint8Array;
    try {
      bytes = await resolveImage(ref, signal);
    } catch (error) {
      if (parentSignal?.aborted) throw parentSignal.reason ?? createAbortError();
      if (signal.aborted) {
        return {
          ok: false,
          diag: { code: "timeout", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
        };
      }
      void error;
      return {
        ok: false,
        diag: { code: "invalid_media", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
      };
    }

    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== ref.size || bytes.byteLength > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        diag: {
          code: "invalid_media",
          ms: Math.max(0, Math.round(performance.now() - startedAt)),
          totalBytes: bytes instanceof Uint8Array ? bytes.byteLength : 0,
          limitBytes: ref.size,
        },
      };
    }

    const expectedHex = ref.digest.startsWith("sha256:") ? ref.digest.slice("sha256:".length) : ref.digest;
    const actualHex = createHash("sha256").update(bytes).digest("hex");
    if (actualHex !== expectedHex) {
      return {
        ok: false,
        diag: { code: "invalid_media", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
      };
    }

    const dims = ref.mime === "image/png" ? parsePngDimensions(bytes) : parseJpegDimensions(bytes);
    if (
      dims === null ||
      dims.width < 1 ||
      dims.height < 1 ||
      dims.width > MAX_IMAGE_DIMENSION ||
      dims.height > MAX_IMAGE_DIMENSION ||
      dims.width * dims.height > MAX_IMAGE_PIXELS
    ) {
      return {
        ok: false,
        diag: { code: "invalid_media", ms: Math.max(0, Math.round(performance.now() - startedAt)) },
      };
    }

    resolved.push(Object.freeze({ mime: ref.mime, bytes }));
  }

  return { ok: true, images: resolved };
}

function evidenceMatchesProvider(provider: Provider, evidence: Evidence): boolean {
  if (provider === "llama-server") return evidence.kind === "token";
  if (provider === "systemone") return evidence.kind === "native";
  return evidence.kind === "scripted";
}

function expectedKeysForQuestion(question: Question): readonly string[] {
  if (question.type === "noul") return ["yes", "no"];
  if (question.type === "choice") return question.options.map(([id]) => id);
  return question.levels.map((_, i) => String(i));
}

function normalizeDistribution(
  raw: Readonly<Record<string, number>>,
  expectedKeys: readonly string[],
): Record<string, number> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const actualKeys = Object.keys(raw);
  if (actualKeys.length !== expectedKeys.length) return null;
  const expectedSet = new Set(expectedKeys);
  let sum = 0;
  for (const key of actualKeys) {
    if (!expectedSet.has(key)) return null;
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1 + PROBABILITY_EPSILON) {
      return null;
    }
    sum += value;
  }
  if (!Number.isFinite(sum) || sum <= 0 || Math.abs(sum - 1) > PROBABILITY_EPSILON) {
    return null;
  }
  const normalized: Record<string, number> = {};
  for (const key of expectedKeys) {
    const value = raw[key];
    if (value === undefined) return null;
    normalized[key] = value / sum;
  }
  return normalized;
}

function computeAnswer<Q extends Question>(
  question: Q,
  rawProbabilities: Readonly<Record<string, number>>,
): { readonly ok: true; readonly answer: Answer<Q> } | { readonly ok: false; readonly code: "invalid_distribution" | "ambiguous" } {
  const expectedKeys = expectedKeysForQuestion(question);
  const norm = normalizeDistribution(rawProbabilities, expectedKeys);
  if (norm === null) return { ok: false, code: "invalid_distribution" };

  if (question.type === "noul") {
    const yes = norm["yes"]!;
    const no = norm["no"]!;
    const answer = yes > no ? true : yes < no ? false : null;
    const confidence = Math.abs(2 * yes - 1);
    return {
      ok: true,
      answer: { type: "noul", yes, no, answer, confidence } as Answer<Q>,
    };
  }

  if (question.type === "choice") {
    const entries = expectedKeys.map((id) => [id, norm[id]!] as const);
    const sorted = [...entries].sort((a, b) => b[1] - a[1]);
    const [topId, p1] = sorted[0]!;
    const [, p2] = sorted[1]!;
    if (p1 === p2) {
      return { ok: false, code: "ambiguous" };
    }
    const confidence = p1 - p2;
    return {
      ok: true,
      answer: {
        type: "choice",
        choice: topId,
        probabilities: norm,
        confidence,
      } as Answer<Q>,
    };
  }

  const probs: number[] = [];
  let score = 0;
  const legend: Record<string, string> = {};
  for (let i = 0; i < question.levels.length; i += 1) {
    const key = String(i);
    const p = norm[key]!;
    probs.push(p);
    score += i * p;
    legend[key] = question.levels[i]!;
  }
  const sorted = [...probs].sort((a, b) => b - a);
  const confidence = sorted[0]! - sorted[1]!;
  return {
    ok: true,
    answer: {
      type: "score",
      score,
      probabilities: norm,
      legend,
      confidence,
    } as Answer<Q>,
  };
}

function makeMeta(
  spec: Spec<DecisionName, unknown, Questions>,
  engine: Engine,
  elapsedMs: number,
  requests: number,
  timing?: Timing,
): Meta {
  return {
    specHash: spec.hash,
    engineId: engine.config.id,
    model: engine.config.model,
    revision: engine.config.revision,
    provider: engine.provider,
    elapsedMs,
    dispatch: engine.dispatch,
    requests,
    ...(timing === undefined ? {} : { timing }),
  };
}

function badFromGood(diag: Good, code: Failure): Bad {
  return {
    ms: diag.ms,
    ...(diag.httpStatus === undefined ? {} : { httpStatus: diag.httpStatus }),
    ...(diag.cacheN === undefined ? {} : { cacheN: diag.cacheN }),
    ...(diag.promptTokens === undefined ? {} : { promptTokens: diag.promptTokens }),
    ...(diag.promptMs === undefined ? {} : { promptMs: diag.promptMs }),
    ...(diag.predictedMs === undefined ? {} : { predictedMs: diag.predictedMs }),
    code,
  };
}

function assembleResult<N extends DecisionName, S, Q extends Questions>(
  spec: Spec<N, S, Q>,
  engine: Engine,
  observations: Observations,
  elapsedMs: number,
): { readonly result: Result<Q>; readonly hasSystemicFailure: boolean } {
  const requests = Number.isInteger(observations.requests) && observations.requests >= 0 ? observations.requests : 0;
  const meta = makeMeta(
    spec as unknown as Spec<DecisionName, unknown, Questions>,
    engine,
    elapsedMs,
    requests,
    observations.timing,
  );

  if (observations.kind === "request_error") {
    const result = spec.ref.output.parse({
      meta,
      kind: "abstain",
      reason: "request",
      diag: observations.diag,
    });
    return { result, hasSystemicFailure: isSystemicBad(observations.diag) };
  }

  const sortedKeys = Object.keys(spec.questions).sort();
  const allowedKeys = new Set(sortedKeys);
  const byKey = new Map<string, Observation>();

  for (const item of observations.items) {
    if (!allowedKeys.has(item.key) || byKey.has(item.key)) {
      const diag: Bad = { code: "bad_response", ms: elapsedMs };
      const result = spec.ref.output.parse({
        meta,
        kind: "abstain",
        reason: "request",
        diag,
      });
      return { result, hasSystemicFailure: false };
    }
    byKey.set(item.key, item.observation);
  }

  const answers: Record<string, Answer<Question>> = {};
  const diagnostics: Record<string, Good> = {};
  const branches: Record<string, Branch<Answer<Question>>> = {};
  let allScored = true;
  let hasSystemicFailure = false;

  for (const key of sortedKeys) {
    const question = spec.questions[key]!;
    const obs = byKey.get(key);
    if (obs === undefined) {
      allScored = false;
      branches[key] = { kind: "abstain", diag: { code: "missing_answer", ms: elapsedMs } };
      continue;
    }
    if (obs.kind === "abstain") {
      allScored = false;
      if (isSystemicBad(obs.diag)) hasSystemicFailure = true;
      branches[key] = { kind: "abstain", diag: obs.diag };
      continue;
    }
    if (!evidenceMatchesProvider(engine.provider, obs.diag.evidence)) {
      allScored = false;
      branches[key] = { kind: "abstain", diag: badFromGood(obs.diag, "protocol_mismatch") };
      continue;
    }

    const computed = computeAnswer(question, obs.probabilities);
    if (!computed.ok) {
      allScored = false;
      branches[key] = { kind: "abstain", diag: badFromGood(obs.diag, computed.code) };
      continue;
    }

    answers[key] = computed.answer;
    diagnostics[key] = obs.diag;
    branches[key] = { kind: "scored", value: computed.answer, diag: obs.diag };
  }

  if (allScored) {
    const result = spec.ref.output.parse({
      meta,
      kind: "scored",
      answers: answers as Answers<Q>,
      diagnostics,
    });
    return { result, hasSystemicFailure: false };
  }

  const result = spec.ref.output.parse({
    meta,
    kind: "abstain",
    reason: "branches",
    branches,
  });
  return { result, hasSystemicFailure };
}

async function executeDecision<N extends DecisionName, S, Q extends Questions>(
  spec: Spec<N, S, Q>,
  engine: Engine,
  runtime: EngineRuntime,
  input: Input<S>,
  ctx: ActionContext,
  resolveImage: ImageResolver | undefined,
): Promise<Result<Q>> {
  const parentSignal = ctx.signal;
  if (parentSignal?.aborted) {
    throw parentSignal.reason ?? createAbortError();
  }

  const startedAt = performance.now();
  const elapsed = (): number => Math.max(0, Math.round(performance.now() - startedAt));

  // Pre-network state serialization & size enforcement before consuming a pool slot or probing.
  let stateJson: string;
  try {
    stateJson = serializeDecisionState(input.state);
  } catch {
    return spec.ref.output.parse({
      meta: makeMeta(spec as unknown as Spec<DecisionName, unknown, Questions>, engine, elapsed(), 0),
      kind: "abstain",
      reason: "request",
      diag: { code: "incomplete_input", ms: elapsed() },
    });
  }

  const totalStateBytes = Buffer.byteLength(stateJson, "utf8");
  if (totalStateBytes > engine.config.maxStateBytes) {
    return spec.ref.output.parse({
      meta: makeMeta(spec as unknown as Spec<DecisionName, unknown, Questions>, engine, elapsed(), 0),
      kind: "abstain",
      reason: "request",
      diag: {
        code: "state_too_large",
        ms: elapsed(),
        totalBytes: totalStateBytes,
        limitBytes: engine.config.maxStateBytes,
        readHint: `Reduce state below ${String(engine.config.maxStateBytes)} UTF-8 bytes before invoking ${spec.name}`,
      },
    });
  }

  // Acquire concurrency permit and circuit-breaker eligibility.
  const acquired = runtime.acquire();
  if (!acquired.ok) {
    return spec.ref.output.parse({
      meta: makeMeta(spec as unknown as Spec<DecisionName, unknown, Questions>, engine, elapsed(), 0),
      kind: "abstain",
      reason: "request",
      diag: { code: acquired.code, ms: elapsed() },
    });
  }

  const lease = acquired.lease;
  const batchController = new AbortController();
  let timedOut = false;
  let parentAborted = false;

  const onParentAbort = (): void => {
    parentAborted = true;
    batchController.abort(parentSignal?.reason ?? createAbortError());
  };
  if (parentSignal !== undefined) {
    if (parentSignal.aborted) {
      parentAborted = true;
      batchController.abort(parentSignal.reason ?? createAbortError());
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    batchController.abort(new DeadlineExceededError(engine.config.timeoutMs));
  }, engine.config.timeoutMs);
  deadlineTimer.unref?.();

  let releaseOutcome: Parameters<EngineRuntime["release"]>[1] = { kind: "cancelled" };

  try {
    if (parentAborted) {
      throw parentSignal?.reason ?? createAbortError();
    }

    const imageRefs = input.images ?? [];
    const media = await resolveAndVerifyImages(
      imageRefs,
      engine,
      resolveImage,
      batchController.signal,
      parentSignal,
      startedAt,
    );
    if (!media.ok) {
      releaseOutcome = media.diag.code === "timeout" ? { kind: "systemic_failure" } : { kind: "pre_network_abstain" };
      return spec.ref.output.parse({
        meta: makeMeta(spec as unknown as Spec<DecisionName, unknown, Questions>, engine, elapsed(), 0),
        kind: "abstain",
        reason: "request",
        diag: media.diag,
      });
    }

    const sortedKeys = Object.keys(spec.questions).sort();
    const batch: Batch = Object.freeze({
      name: spec.name,
      specHash: spec.hash,
      stateJson,
      images: media.images,
      questions: Object.freeze(
        sortedKeys.map((key) => Object.freeze({ key, question: spec.questions[key]! })),
      ),
    });

    let observations: Observations;
    try {
      observations = await engine.evaluate(batch, batchController.signal);
    } catch (error) {
      if (parentAborted || parentSignal?.aborted) {
        releaseOutcome = { kind: "cancelled" };
        throw parentSignal?.reason ?? createAbortError();
      }
      if (timedOut || error instanceof DeadlineExceededError || isAbortError(error)) {
        releaseOutcome = { kind: "systemic_failure" };
        return spec.ref.output.parse({
          meta: makeMeta(spec as unknown as Spec<DecisionName, unknown, Questions>, engine, elapsed(), 0),
          kind: "abstain",
          reason: "request",
          diag: { code: "timeout", ms: elapsed() },
        });
      }
      releaseOutcome = { kind: "systemic_failure" };
      return spec.ref.output.parse({
        meta: makeMeta(spec as unknown as Spec<DecisionName, unknown, Questions>, engine, elapsed(), 0),
        kind: "abstain",
        reason: "request",
        diag: { code: "transport", ms: elapsed() },
      });
    }

    if (parentAborted || parentSignal?.aborted) {
      releaseOutcome = { kind: "cancelled" };
      throw parentSignal?.reason ?? createAbortError();
    }

    const { result, hasSystemicFailure } = assembleResult(spec, engine, observations, elapsed());

    if (result.kind === "scored") {
      releaseOutcome = { kind: "scored" };
    } else if (hasSystemicFailure) {
      releaseOutcome = { kind: "systemic_failure" };
    } else if (result.reason === "request" && observations.requests === 0) {
      releaseOutcome = { kind: "pre_network_abstain" };
    } else {
      releaseOutcome = { kind: "branch_local_abstain" };
    }

    return result;
  } finally {
    clearTimeout(deadlineTimer);
    if (parentSignal !== undefined) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
    runtime.release(lease, releaseOutcome);
  }
}

function assertEngineCompatibility(spec: Spec<DecisionName, unknown, Questions>, engine: Engine): void {
  const questionEntries = Object.entries(spec.questions);
  if (questionEntries.length > engine.capabilities.maxQuestions) {
    throw new Error(
      `decision "${spec.name}" has ${String(questionEntries.length)} questions, exceeding engine "${engine.config.id}" limit of ${String(engine.capabilities.maxQuestions)}`,
    );
  }
  const supportedTypes = new Set(engine.capabilities.types);
  for (const [key, q] of questionEntries) {
    if (!supportedTypes.has(q.type)) {
      throw new Error(
        `decision "${spec.name}" question "${key}" uses unsupported type "${q.type}" for engine "${engine.config.id}" (supports: ${engine.capabilities.types.join(", ")})`,
      );
    }
    if (q.type === "choice" && q.options.length > engine.capabilities.maxOptions) {
      throw new Error(
        `decision "${spec.name}" question "${key}" has ${String(q.options.length)} options, exceeding engine "${engine.config.id}" limit of ${String(engine.capabilities.maxOptions)}`,
      );
    }
    if (q.type === "score" && q.levels.length > engine.capabilities.maxOptions) {
      throw new Error(
        `decision "${spec.name}" question "${key}" has ${String(q.levels.length)} levels, exceeding engine "${engine.config.id}" limit of ${String(engine.capabilities.maxOptions)}`,
      );
    }
  }
}

/**
 * Binds a typed decision `Spec` to a concrete `Engine`, verifying static
 * capability compatibility and capturing `<N, S, Q>` inside an opaque `Binding`.
 */
export function bind<N extends DecisionName, S, Q extends Questions>(
  spec: Spec<N, S, Q>,
  engine: Engine,
): Binding {
  validateEngineConfig(engine.config);
  assertEngineCompatibility(spec as unknown as Spec<DecisionName, unknown, Questions>, engine);

  const internal: InternalBinding = {
    [bound]: true,
    name: spec.name,
    [bindingInternal]: {
      engine,
      install(api, runtime, resolveImage) {
        api.action(
          action(spec.ref, {
            effect: "read",
            world: "external",
            recovery: "repeat",
            run: (input, ctx) => executeDecision(spec, engine, runtime, input, ctx, resolveImage),
          }),
        );
      },
    },
  };
  return Object.freeze(internal);
}

function asInternalBinding(candidate: Binding, index: number): InternalBinding {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    (candidate as Partial<InternalBinding>)[bound] !== true ||
    typeof (candidate as Partial<InternalBinding>)[bindingInternal]?.install !== "function"
  ) {
    throw new TypeError(`decision bindings[${String(index)}] must be created with bind(spec, engine)`);
  }
  return candidate as InternalBinding;
}

/**
 * Creates the `@niwa-labs/decision` Niwa plugin registering each bound decision
 * `ActionRef` with its shared per-engine execution plane (concurrency pool,
 * shared batch deadline, and sliding circuit breaker).
 */
export function decision(options: DecisionPluginOptions): Plugin {
  if (typeof options !== "object" || options === null || !Array.isArray(options.bindings)) {
    throw new TypeError("decision() requires { bindings }");
  }
  const now = options.now ?? (() => Date.now());
  const seenNames = new Set<string>();
  const enginesById = new Map<string, Engine>();
  const validated: InternalBinding[] = [];

  for (let i = 0; i < options.bindings.length; i += 1) {
    const entry = asInternalBinding(options.bindings[i]!, i);
    if (seenNames.has(entry.name)) {
      throw new Error(`decision() received duplicate action binding "${entry.name}"`);
    }
    seenNames.add(entry.name);

    const eng = entry[bindingInternal].engine;
    validateEngineConfig(eng.config);
    const existing = enginesById.get(eng.config.id);
    if (existing !== undefined && existing !== eng) {
      throw new Error(
        `decision() received distinct Engine instances sharing engineId "${eng.config.id}"; share a single Engine instance across bindings`,
      );
    }
    enginesById.set(eng.config.id, eng);
    validated.push(entry);
  }

  const runtimes = new Map<Engine, EngineRuntime>();
  for (const eng of enginesById.values()) {
    runtimes.set(eng, new EngineRuntime(eng, now));
  }

  return plugin("decision", (api) => {
    for (const entry of validated) {
      const meta = entry[bindingInternal];
      const runtime = runtimes.get(meta.engine)!;
      meta.install(api, runtime, options.resolveImage);
    }
  });
}
