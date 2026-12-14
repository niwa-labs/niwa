/**
 * Reusable diagnostic probe batch for `llama-server` decision endpoints.
 *
 * Inspects server inventory (`/health`, `/v1/models`, `/props`, `/slots`),
 * checks `/v1/systemone` capability, exercises canonical `qev-labels-v2`
 * single-token decoding across `noul`, `choice`, `score`, prefix cache reuse
 * (Q2), thinking suppression, compact binary comparison (`jev2b`), and an
 * optional synthetic 1x1 PNG multimodal probe. Never dumps environment variables,
 * bearer tokens, or full raw server bodies.
 */

import {
  classifyHttpError,
  elapsedSince,
  isAbortError,
  readLimitedBody,
  resolveAuthHeader,
  validateEndpointUrl,
  validateNonEmptyString,
  validatePositiveInt,
} from "./http.ts";
import { parseJsonStrict, serializeDecisionState } from "./json.ts";
import {
  LLAMA_MAX_OPTIONS,
  LLAMA_MAX_RESPONSE_BYTES,
  decodeLlamaSingleToken,
  renderQevLabelsV2,
} from "./llama-server.ts";
import type { Failure, Question } from "./records.ts";

/** Valid minimal 1x1 RGB PNG (67 bytes) for synthetic multimodal probing. */
export const SYNTHETIC_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

export interface ProbeBatchOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly revision?: string;
  readonly contextTokens?: number;
  readonly credential?: () => Promise<string>;
  readonly timeoutMs?: number;
  readonly totalBudgetMs?: number;
  readonly mode?: "startup" | "full";
  readonly skipVision?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export type ProbeScenarioStatus = "pass" | "fail" | "not_run";

export interface ProbeScenarioResult {
  readonly id: string;
  readonly status: ProbeScenarioStatus;
  readonly ms: number;
  readonly httpStatus?: number;
  readonly code?: Failure;
  readonly cacheN?: number;
  readonly promptTokens?: number;
  readonly promptMs?: number;
  readonly predictedMs?: number;
  readonly allowedTokenMass?: number;
  readonly selected?: string;
  readonly topCount?: number;
  readonly note?: string;
}

export interface ProbeInventory {
  readonly models?: readonly string[];
  readonly modelFound?: boolean;
  readonly buildInfo?: string;
  readonly totalSlots?: number;
  readonly contextPerSlot?: number;
  readonly visionDeclared?: boolean;
}

export interface ProbeBatchReport {
  readonly baseUrl: string;
  readonly model: string;
  readonly revision: string;
  readonly mode: "startup" | "full";
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly serverReady: boolean;
  readonly inferenceReady: boolean;
  readonly visionReady: boolean | null;
  readonly systemOneAvailable: boolean | null;
  readonly inventory: ProbeInventory;
  readonly scenarios: readonly ProbeScenarioResult[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function timedFetch(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly response: Response; readonly ms: number }
  | { readonly ok: false; readonly code: Failure; readonly ms: number }
> {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchFn(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    return { ok: true, response, ms: elapsedSince(start) };
  } catch (error) {
    const code: Failure = controller.signal.aborted || isAbortError(error) ? "timeout" : "transport";
    return { ok: false, code, ms: elapsedSince(start) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeGetJson(
  fetchFn: typeof fetch,
  url: string,
  authHeader: string | undefined,
  timeoutMs: number,
): Promise<{
  readonly ok: boolean;
  readonly ms: number;
  readonly httpStatus?: number;
  readonly code?: Failure;
  readonly parsed?: unknown;
}> {
  const start = performance.now();
  const res = await timedFetch(
    fetchFn,
    url,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(authHeader === undefined ? {} : { authorization: authHeader }),
      },
    },
    timeoutMs,
  );
  if (!res.ok) return { ok: false, ms: res.ms, code: res.code };

  const body = await readLimitedBody(res.response, LLAMA_MAX_RESPONSE_BYTES);
  const ms = elapsedSince(start);
  if (!body.ok) return { ok: false, ms, httpStatus: res.response.status, code: "bad_response" };
  if (!res.response.ok) {
    return {
      ok: false,
      ms,
      httpStatus: res.response.status,
      code: classifyHttpError(res.response.status, body.text),
    };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(body.text);
  } catch {
    return { ok: false, ms, httpStatus: res.response.status, code: "bad_response" };
  }
  return { ok: true, ms, httpStatus: res.response.status, parsed };
}

async function probeInferenceQuestion(opts: {
  readonly id: string;
  readonly fetchFn: typeof fetch;
  readonly url: string;
  readonly authHeader?: string;
  readonly model: string;
  readonly contextTokens: number;
  readonly timeoutMs: number;
  readonly stateJson: string;
  readonly question: Question;
  readonly withSyntheticPng?: boolean;
  readonly customSystem?: string;
  readonly customUser?: string;
  readonly customAllowedLetters?: readonly string[];
  readonly customLetterToKey?: Readonly<Record<string, string>>;
}): Promise<ProbeScenarioResult> {
  const start = performance.now();
  const rendered = renderQevLabelsV2(opts.stateJson, opts.question);
  const system = opts.customSystem ?? rendered.system;
  const userText = opts.customUser ?? rendered.userText;
  const allowedLetters = opts.customAllowedLetters ?? rendered.allowedLetters;
  const letterToKey = opts.customLetterToKey ?? rendered.letterToKey;

  const userContent = opts.withSyntheticPng
    ? [
        { type: "image_url" as const, image_url: { url: `data:image/png;base64,${SYNTHETIC_1X1_PNG_BASE64}` } },
        { type: "text" as const, text: userText },
      ]
    : userText;

  const payload = JSON.stringify({
    model: opts.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: userContent },
    ],
    stream: false,
    max_tokens: 1,
    temperature: 0,
    logprobs: true,
    top_logprobs: LLAMA_MAX_OPTIONS,
    cache_prompt: true,
    chat_template_kwargs: { enable_thinking: false },
  });

  const fetched = await timedFetch(
    opts.fetchFn,
    opts.url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(opts.authHeader === undefined ? {} : { authorization: opts.authHeader }),
      },
      body: payload,
    },
    opts.timeoutMs,
  );
  if (!fetched.ok) {
    return { id: opts.id, status: "fail", ms: fetched.ms, code: fetched.code };
  }

  const body = await readLimitedBody(fetched.response, LLAMA_MAX_RESPONSE_BYTES);
  const ms = elapsedSince(start);
  if (!body.ok) {
    return {
      id: opts.id,
      status: "fail",
      ms,
      httpStatus: fetched.response.status,
      code: "bad_response",
      note: `response exceeded ${String(body.limitBytes)} bytes`,
    };
  }
  if (!fetched.response.ok) {
    return {
      id: opts.id,
      status: "fail",
      ms,
      httpStatus: fetched.response.status,
      code: classifyHttpError(fetched.response.status, body.text),
    };
  }

  const decoded = decodeLlamaSingleToken(
    body.text,
    opts.model,
    opts.contextTokens,
    allowedLetters,
    letterToKey,
    ms,
    fetched.response.status,
  );

  if (decoded.observation.kind === "abstain") {
    const d = decoded.observation.diag;
    return {
      id: opts.id,
      status: "fail",
      ms: d.ms,
      ...(d.httpStatus === undefined ? {} : { httpStatus: d.httpStatus }),
      code: d.code,
      ...(d.cacheN === undefined ? {} : { cacheN: d.cacheN }),
      ...(d.promptTokens === undefined ? {} : { promptTokens: d.promptTokens }),
      ...(d.promptMs === undefined ? {} : { promptMs: d.promptMs }),
      ...(d.predictedMs === undefined ? {} : { predictedMs: d.predictedMs }),
    };
  }

  const d = decoded.observation.diag;
  const tok = d.evidence.kind === "token" ? d.evidence : undefined;
  return {
    id: opts.id,
    status: "pass",
    ms: d.ms,
    ...(d.httpStatus === undefined ? {} : { httpStatus: d.httpStatus }),
    ...(d.cacheN === undefined ? {} : { cacheN: d.cacheN }),
    ...(d.promptTokens === undefined ? {} : { promptTokens: d.promptTokens }),
    ...(d.promptMs === undefined ? {} : { promptMs: d.promptMs }),
    ...(d.predictedMs === undefined ? {} : { predictedMs: d.predictedMs }),
    ...(tok === undefined
      ? {}
      : {
          allowedTokenMass: tok.allowedTokenMass,
          selected: tok.selected,
          topCount: tok.topCount,
        }),
  };
}

/**
 * Runs a bounded diagnostic probe batch against a `llama-server` endpoint and
 * returns a sanitized structured report suitable for operator inspection.
 */
export async function runDecisionProbeBatch(options: ProbeBatchOptions): Promise<ProbeBatchReport> {
  const baseUrl = validateEndpointUrl(options.baseUrl);
  const model = validateNonEmptyString(options.model, "probe.model");
  const revision = options.revision ?? "probe";
  const contextTokens = options.contextTokens === undefined ? 8192 : validatePositiveInt(options.contextTokens, "probe.contextTokens");
  const timeoutMs = options.timeoutMs === undefined ? 5_000 : validatePositiveInt(options.timeoutMs, "probe.timeoutMs");
  const totalBudgetMs =
    options.totalBudgetMs === undefined ? 60_000 : validatePositiveInt(options.totalBudgetMs, "probe.totalBudgetMs");
  const mode = options.mode ?? "full";
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const startedAtIso = new Date().toISOString();
  const batchStart = performance.now();
  const scenarios: ProbeScenarioResult[] = [];

  const remainingBudget = (): number => Math.max(0, totalBudgetMs - elapsedSince(batchStart));
  const stepTimeout = (): number => Math.min(timeoutMs, remainingBudget());

  const auth = await resolveAuthHeader(options.credential);
  if (!auth.ok) {
    return {
      baseUrl,
      model,
      revision,
      mode,
      startedAt: startedAtIso,
      elapsedMs: elapsedSince(batchStart),
      serverReady: false,
      inferenceReady: false,
      visionReady: null,
      systemOneAvailable: null,
      inventory: {},
      scenarios: [{ id: "auth", status: "fail", ms: elapsedSince(batchStart), code: "unauthorized" }],
    };
  }
  const authHeader = auth.header;

  let modelsList: string[] | undefined;
  let modelFound: boolean | undefined;
  let buildInfo: string | undefined;
  let totalSlots: number | undefined;
  let contextPerSlot: number | undefined;
  let visionDeclared: boolean | undefined;

  // 1. GET /health
  const health = await probeGetJson(fetchFn, `${baseUrl}/health`, authHeader, stepTimeout());
  scenarios.push({
    id: "health",
    status: health.ok ? "pass" : "fail",
    ms: health.ms,
    ...(health.httpStatus === undefined ? {} : { httpStatus: health.httpStatus }),
    ...(health.code === undefined ? {} : { code: health.code }),
  });

  // 2. GET /v1/models
  const models = remainingBudget() > 0
    ? await probeGetJson(fetchFn, `${baseUrl}/v1/models`, authHeader, stepTimeout())
    : undefined;
  if (models === undefined) {
    scenarios.push({ id: "models", status: "not_run", ms: 0, note: "budget exhausted" });
  } else {
    if (models.ok) {
      const data = asRecord(models.parsed)?.["data"];
      if (Array.isArray(data)) {
        modelsList = data
          .map((item) => asRecord(item)?.["id"])
          .filter((id): id is string => typeof id === "string");
        modelFound = modelsList.includes(model);
      }
    }
    scenarios.push({
      id: "models",
      status: models.ok && modelFound !== false ? "pass" : "fail",
      ms: models.ms,
      ...(models.httpStatus === undefined ? {} : { httpStatus: models.httpStatus }),
      ...(models.code !== undefined ? { code: models.code } : modelFound === false ? { code: "model_mismatch" } : {}),
    });
  }

  // 3. GET /props
  const props = remainingBudget() > 0
    ? await probeGetJson(fetchFn, `${baseUrl}/props`, authHeader, stepTimeout())
    : undefined;
  if (props === undefined) {
    scenarios.push({ id: "props", status: "not_run", ms: 0, note: "budget exhausted" });
  } else {
    if (props.ok) {
      const rec = asRecord(props.parsed);
      if (typeof rec?.["build_info"] === "string") buildInfo = rec["build_info"];
      if (typeof rec?.["total_slots"] === "number" && Number.isInteger(rec["total_slots"])) {
        totalSlots = rec["total_slots"];
      }
      const dgs = asRecord(rec?.["default_generation_settings"]);
      if (typeof dgs?.["n_ctx"] === "number" && Number.isInteger(dgs["n_ctx"])) {
        contextPerSlot = dgs["n_ctx"];
      }
      const modalities = asRecord(rec?.["modalities"]);
      if (typeof modalities?.["vision"] === "boolean") {
        visionDeclared = modalities["vision"];
      }
    }
    scenarios.push({
      id: "props",
      status: props.ok ? "pass" : "fail",
      ms: props.ms,
      ...(props.httpStatus === undefined ? {} : { httpStatus: props.httpStatus }),
      ...(props.code === undefined ? {} : { code: props.code }),
    });
  }

  // 4. GET /slots
  const slots = remainingBudget() > 0
    ? await probeGetJson(fetchFn, `${baseUrl}/slots`, authHeader, stepTimeout())
    : undefined;
  if (slots === undefined) {
    scenarios.push({ id: "slots", status: "not_run", ms: 0, note: "budget exhausted" });
  } else {
    if (slots.ok && Array.isArray(slots.parsed)) {
      if (totalSlots === undefined) totalSlots = slots.parsed.length;
      const first = asRecord(slots.parsed[0]);
      if (contextPerSlot === undefined && typeof first?.["n_ctx"] === "number" && Number.isInteger(first["n_ctx"])) {
        contextPerSlot = first["n_ctx"];
      }
    }
    scenarios.push({
      id: "slots",
      status: slots.ok ? "pass" : "fail",
      ms: slots.ms,
      ...(slots.httpStatus === undefined ? {} : { httpStatus: slots.httpStatus }),
      ...(slots.code === undefined ? {} : { code: slots.code }),
    });
  }

  // 5. POST /v1/systemone capability check
  let systemOneAvailable: boolean | null = null;
  if (remainingBudget() > 0) {
    const sysStart = performance.now();
    const sysRes = await timedFetch(
      fetchFn,
      `${baseUrl}/v1/systemone`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(authHeader === undefined ? {} : { authorization: authHeader }),
        },
        body: "{}",
      },
      stepTimeout(),
    );
    if (!sysRes.ok) {
      systemOneAvailable = false;
      scenarios.push({ id: "systemone_capability", status: "fail", ms: sysRes.ms, code: sysRes.code });
    } else {
      await sysRes.response.body?.cancel().catch(() => {});
      const sysMs = elapsedSince(sysStart);
      const supported = sysRes.response.status !== 404 && sysRes.response.status !== 501 && sysRes.response.status < 500;
      systemOneAvailable = supported;
      scenarios.push({
        id: "systemone_capability",
        status: supported ? "pass" : "fail",
        ms: sysMs,
        httpStatus: sysRes.response.status,
        ...(supported ? {} : { code: "unsupported" }),
      });
    }
  } else {
    scenarios.push({ id: "systemone_capability", status: "not_run", ms: 0, note: "budget exhausted" });
  }

  const completionsUrl = `${baseUrl}/v1/chat/completions`;
  const effectiveCtx = contextPerSlot ?? contextTokens;
  const sharedStateJson = serializeDecisionState({
    summary: "Update access validation in request router",
    files: ["src/router.ts", "src/auth.ts"],
    severity: "high",
  });

  const positiveNoul: Question = {
    type: "noul",
    instructions: "Does this change touch access validation?",
    criteria: { yes: "Access validation is modified", no: "Access validation is untouched" },
  };
  const negativeNoul: Question = {
    type: "noul",
    instructions: "Is this a documentation-only change?",
    criteria: { yes: "Only documentation files changed", no: "Code files changed" },
  };
  const choiceQuestion: Question = {
    type: "choice",
    instructions: "Which review profile fits best?",
    options: [
      ["schema", "Data model changes"],
      ["runtime", "Runtime execution changes"],
      ["both", "Both schema and runtime"],
    ],
  };
  const scoreQuestion: Question = {
    type: "score",
    instructions: "Rate the expected blast radius.",
    levels: ["Local", "One package", "Multiple packages", "All installations"],
  };

  // 6. Primary canonical qev-v2 no-think positive probe
  let primaryPassed = false;
  if (remainingBudget() > 0) {
    const q1 = await probeInferenceQuestion({
      id: "qev_v2_noul_positive",
      fetchFn,
      url: completionsUrl,
      authHeader,
      model,
      contextTokens: effectiveCtx,
      timeoutMs: stepTimeout(),
      stateJson: sharedStateJson,
      question: positiveNoul,
    });
    primaryPassed = q1.status === "pass";
    scenarios.push(q1);
  } else {
    scenarios.push({ id: "qev_v2_noul_positive", status: "not_run", ms: 0, note: "budget exhausted" });
  }

  const skipDependent = mode === "startup" && !primaryPassed;

  // 7. Prefix cache Q2 on the exact same state prefix
  if (skipDependent || remainingBudget() <= 0) {
    scenarios.push({
      id: "qev_v2_prefix_cache_q2",
      status: "not_run",
      ms: 0,
      note: skipDependent ? "skipped after primary probe failure in startup mode" : "budget exhausted",
    });
  } else {
    scenarios.push(
      await probeInferenceQuestion({
        id: "qev_v2_prefix_cache_q2",
        fetchFn,
        url: completionsUrl,
        authHeader,
        model,
        contextTokens: effectiveCtx,
        timeoutMs: stepTimeout(),
        stateJson: sharedStateJson,
        question: negativeNoul,
      }),
    );
  }

  // 8. Negative control + thinking suppression check
  if (skipDependent || remainingBudget() <= 0) {
    scenarios.push({
      id: "qev_v2_thinking_check",
      status: "not_run",
      ms: 0,
      note: skipDependent ? "skipped after primary probe failure in startup mode" : "budget exhausted",
    });
  } else {
    const thinkProbe = await probeInferenceQuestion({
      id: "qev_v2_thinking_check",
      fetchFn,
      url: completionsUrl,
      authHeader,
      model,
      contextTokens: effectiveCtx,
      timeoutMs: stepTimeout(),
      stateJson: sharedStateJson,
      question: {
        type: "noul",
        instructions: "Carefully determine whether any file ends with .ts.",
      },
    });
    scenarios.push(thinkProbe);
  }

  // 9. Compact jev2b comparison probe (same state, Y/N compact prompt)
  if (mode === "startup" || remainingBudget() <= 0) {
    scenarios.push({
      id: "jev2b_comparison",
      status: "not_run",
      ms: 0,
      note: mode === "startup" ? "full mode only" : "budget exhausted",
    });
  } else {
    scenarios.push(
      await probeInferenceQuestion({
        id: "jev2b_comparison",
        fetchFn,
        url: completionsUrl,
        authHeader,
        model,
        contextTokens: effectiveCtx,
        timeoutMs: stepTimeout(),
        stateJson: sharedStateJson,
        question: positiveNoul,
        customSystem: "Respond with only A (yes) or B (no).",
        customUser: `${sharedStateJson}\nQ: Does this change touch access validation? (A=yes, B=no)`,
        customAllowedLetters: ["A", "B"],
        customLetterToKey: { A: "yes", B: "no" },
      }),
    );
  }

  // 10. Choice probe
  if (skipDependent || remainingBudget() <= 0) {
    scenarios.push({
      id: "qev_v2_choice",
      status: "not_run",
      ms: 0,
      note: skipDependent ? "skipped after primary probe failure in startup mode" : "budget exhausted",
    });
  } else {
    scenarios.push(
      await probeInferenceQuestion({
        id: "qev_v2_choice",
        fetchFn,
        url: completionsUrl,
        authHeader,
        model,
        contextTokens: effectiveCtx,
        timeoutMs: stepTimeout(),
        stateJson: sharedStateJson,
        question: choiceQuestion,
      }),
    );
  }

  // 11. Score probe
  if (skipDependent || remainingBudget() <= 0) {
    scenarios.push({
      id: "qev_v2_score",
      status: "not_run",
      ms: 0,
      note: skipDependent ? "skipped after primary probe failure in startup mode" : "budget exhausted",
    });
  } else {
    scenarios.push(
      await probeInferenceQuestion({
        id: "qev_v2_score",
        fetchFn,
        url: completionsUrl,
        authHeader,
        model,
        contextTokens: effectiveCtx,
        timeoutMs: stepTimeout(),
        stateJson: sharedStateJson,
        question: scoreQuestion,
      }),
    );
  }

  // 12. Synthetic 1x1 PNG multimodal probe
  let visionReady: boolean | null = null;
  if (options.skipVision === true || visionDeclared === false || skipDependent || remainingBudget() <= 0) {
    scenarios.push({
      id: "qev_v2_multimodal_png",
      status: "not_run",
      ms: 0,
      note:
        options.skipVision === true
          ? "skipped by options"
          : visionDeclared === false
            ? "server declared vision=false"
            : skipDependent
              ? "skipped after primary probe failure in startup mode"
              : "budget exhausted",
    });
  } else {
    const visionRes = await probeInferenceQuestion({
      id: "qev_v2_multimodal_png",
      fetchFn,
      url: completionsUrl,
      authHeader,
      model,
      contextTokens: effectiveCtx,
      timeoutMs: stepTimeout(),
      stateJson: sharedStateJson,
      question: positiveNoul,
      withSyntheticPng: true,
    });
    visionReady = visionRes.status === "pass";
    scenarios.push(visionRes);
  }

  // 13. Strict decoder verification summary across executed inference scenarios
  const inferenceIds = new Set([
    "qev_v2_noul_positive",
    "qev_v2_prefix_cache_q2",
    "qev_v2_thinking_check",
    "qev_v2_choice",
    "qev_v2_score",
  ]);
  const executedInference = scenarios.filter((s) => inferenceIds.has(s.id) && s.status !== "not_run");
  const allStrictOk = executedInference.length > 0 && executedInference.every((s) => s.status === "pass");
  scenarios.push({
    id: "strict_decoder_verification",
    status: executedInference.length === 0 ? "not_run" : allStrictOk ? "pass" : "fail",
    ms: 0,
    note:
      executedInference.length === 0
        ? "no inference scenarios executed"
        : `${String(executedInference.filter((s) => s.status === "pass").length)}/${String(executedInference.length)} inference probes passed strict single-token decoding`,
  });

  const serverReady = health.ok && (models?.ok ?? false) && modelFound !== false;
  const inferenceReady = primaryPassed;

  return {
    baseUrl,
    model,
    revision,
    mode,
    startedAt: startedAtIso,
    elapsedMs: elapsedSince(batchStart),
    serverReady,
    inferenceReady,
    visionReady,
    systemOneAvailable,
    inventory: {
      ...(modelsList === undefined ? {} : { models: modelsList }),
      ...(modelFound === undefined ? {} : { modelFound }),
      ...(buildInfo === undefined ? {} : { buildInfo }),
      ...(totalSlots === undefined ? {} : { totalSlots }),
      ...(contextPerSlot === undefined ? {} : { contextPerSlot }),
      ...(visionDeclared === undefined ? {} : { visionDeclared }),
    },
    scenarios,
  };
}
