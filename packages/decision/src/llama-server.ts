/**
 * `llama-server` decision engine adapter: canonical `qev-labels-v2` shared-prefix
 * prompt rendering, sequential per-question dispatch over the identical `<state>`
 * prefix, and strict single-token logprobs decoding.
 */

import type { Batch, Endpoint, Engine, Observation, Observations } from "./engine.ts";
import {
  classifyHttpError,
  elapsedSince,
  estimatePromptTokens,
  isAbortError,
  readLimitedBody,
  resolveAuthHeader,
  validateEndpointUrl,
  validateEngineConfig,
} from "./http.ts";
import { parseJsonStrict } from "./json.ts";
import { OBSERVED_MASS_TOLERANCE } from "./records.ts";
import type { Bad, Failure, Good, Question, Timing } from "./records.ts";

export const LLAMA_SYSTEM_PROMPT =
  "Apply the question to the state. Choose exactly one of the listed options. Respond with only its uppercase letter, with no explanation or reasoning.";

export const LLAMA_MAX_RESPONSE_BYTES = 131_072; // 128 KiB
export const LLAMA_MAX_OPTIONS = 20;
export const LLAMA_MAX_QUESTIONS = 32;

const LETTERS = "ABCDEFGHIJKLMNOPQRST"; // 20 ASCII uppercase labels A..T
const THINK_TAG_PATTERN = /<\/?think\b/i;

export interface RenderedQevPrompt {
  readonly system: string;
  readonly statePrefix: string;
  readonly questionSuffix: string;
  readonly userText: string;
  readonly allowedLetters: readonly string[];
  readonly letterToKey: Readonly<Record<string, string>>;
}

/**
 * Renders a canonical `qev-labels-v2` prompt for one question over a
 * byte-identical `<state>` prefix.
 */
export function renderQevLabelsV2(stateJson: string, question: Question): RenderedQevPrompt {
  const statePrefix = `<state>\n${stateJson}\n</state>`;
  const allowedLetters: string[] = [];
  const letterToKey: Record<string, string> = {};
  const optionLines: string[] = [];
  let header: string;

  if (question.type === "noul") {
    header = `Question: ${question.instructions}`;
    const yesDesc = question.criteria?.yes ?? "Yes";
    const noDesc = question.criteria?.no ?? "No";
    allowedLetters.push("A", "B");
    letterToKey["A"] = "yes";
    letterToKey["B"] = "no";
    optionLines.push(`A. yes: ${yesDesc}`, `B. no: ${noDesc}`);
  } else if (question.type === "choice") {
    if (question.options.length > LLAMA_MAX_OPTIONS) {
      throw new RangeError(`choice question exceeds llama-server limit of ${String(LLAMA_MAX_OPTIONS)} options`);
    }
    header = `Question: ${question.instructions}`;
    for (let i = 0; i < question.options.length; i += 1) {
      const letter = LETTERS[i]!;
      const [id, meaning] = question.options[i]!;
      allowedLetters.push(letter);
      letterToKey[letter] = id;
      optionLines.push(`${letter}. ${id}: ${meaning}`);
    }
  } else {
    if (question.levels.length > LLAMA_MAX_OPTIONS) {
      throw new RangeError(`score question exceeds llama-server limit of ${String(LLAMA_MAX_OPTIONS)} levels`);
    }
    header = `Rate the state: ${question.instructions}`;
    for (let i = 0; i < question.levels.length; i += 1) {
      const letter = LETTERS[i]!;
      const label = question.levels[i]!;
      allowedLetters.push(letter);
      letterToKey[letter] = String(i);
      optionLines.push(`${letter}. ${String(i)}: ${label}`);
    }
  }

  const questionSuffix = `${header}\n\nOptions:\n${optionLines.join("\n")}\n\nAnswer with one letter: ${allowedLetters.join(", ")}.`;
  const userText = `${statePrefix}\n\n${questionSuffix}`;

  return {
    system: LLAMA_SYSTEM_PROMPT,
    statePrefix,
    questionSuffix,
    userText,
    allowedLetters,
    letterToKey,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function nonNegFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractTiming(body: Record<string, unknown>, ms: number, httpStatus: number): Timing {
  const timings = asRecord(body["timings"]);
  const usage = asRecord(body["usage"]);
  const promptDetails = usage === null ? null : asRecord(usage["prompt_tokens_details"]);

  const cacheN =
    nonNegInt(timings?.["cache_n"]) ?? nonNegInt(promptDetails?.["cached_tokens"]);
  const promptTokens =
    nonNegInt(usage?.["prompt_tokens"]) ?? nonNegInt(timings?.["prompt_n"]);
  const promptMs = nonNegFinite(timings?.["prompt_ms"]);
  const predictedMs = nonNegFinite(timings?.["predicted_ms"]);

  return {
    ms,
    httpStatus,
    ...(cacheN === undefined ? {} : { cacheN }),
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(promptMs === undefined ? {} : { promptMs }),
    ...(predictedMs === undefined ? {} : { predictedMs }),
  };
}

function bytesMatchUtf8(rawBytes: unknown, token: string): boolean {
  if (rawBytes === undefined || rawBytes === null) return true;
  if (!Array.isArray(rawBytes)) return false;
  const expected = Buffer.from(token, "utf8");
  if (rawBytes.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (rawBytes[i] !== expected[i]) return false;
  }
  return true;
}

export interface DecodeLlamaResult {
  readonly observation: Observation;
  readonly systemic?: boolean;
}

/**
 * Strictly decodes a single-token `/v1/chat/completions` logprobs response
 * against the allowed uppercase ASCII alphabet using exact `logsumexp`.
 */
export function decodeLlamaSingleToken(
  rawText: string,
  expectedModel: string,
  contextTokens: number,
  allowedLetters: readonly string[],
  letterToKey: Readonly<Record<string, string>>,
  ms: number,
  httpStatus: number,
): DecodeLlamaResult {
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(rawText);
  } catch {
    return { observation: { kind: "abstain", diag: { code: "bad_response", ms, httpStatus } } };
  }

  const body = asRecord(parsed);
  if (body === null) {
    return { observation: { kind: "abstain", diag: { code: "bad_response", ms, httpStatus } } };
  }

  const timing = extractTiming(body, ms, httpStatus);
  const fail = (code: Failure, systemic = false): DecodeLlamaResult => ({
    observation: { kind: "abstain", diag: { ...timing, code } },
    systemic,
  });

  // Model identity check.
  if (typeof body["model"] !== "string" || body["model"] !== expectedModel) {
    return fail("model_mismatch", true);
  }

  // Context truncation check from server token accounting.
  if (timing.promptTokens !== undefined && timing.promptTokens >= contextTokens) {
    return fail("context_overflow", true);
  }

  // Single choice with index 0.
  const choices = body["choices"];
  if (!Array.isArray(choices) || choices.length !== 1) {
    return fail("bad_response");
  }
  const choice = asRecord(choices[0]);
  if (choice === null || choice["index"] !== 0) {
    return fail("bad_response");
  }

  const finishReason = choice["finish_reason"];
  if (finishReason !== "stop" && finishReason !== "length") {
    return fail("bad_response");
  }

  const message = asRecord(choice["message"]);
  if (message === null) {
    return fail("bad_response");
  }

  // Reject any tool calls.
  const toolCalls = message["tool_calls"];
  if (toolCalls !== undefined && toolCalls !== null) {
    if (!Array.isArray(toolCalls) || toolCalls.length > 0) {
      return fail("bad_response");
    }
  }

  // Reject any thinking / reasoning leak before inspecting content.
  const reasoningContent = message["reasoning_content"];
  const reasoning = message["reasoning"];
  if (
    (typeof reasoningContent === "string" && reasoningContent.length > 0) ||
    (typeof reasoning === "string" && reasoning.length > 0)
  ) {
    return fail("thinking");
  }

  const content = message["content"];
  if (typeof content !== "string" || content.length === 0) {
    return fail("invalid_token");
  }
  if (THINK_TAG_PATTERN.test(content)) {
    return fail("thinking");
  }

  const allowedSet = new Set(allowedLetters);
  if (content.length !== 1 || !allowedSet.has(content)) {
    return fail("invalid_token");
  }

  // Strict single-position logprobs validation.
  const logprobs = asRecord(choice["logprobs"]);
  const lpContent = logprobs?.["content"];
  if (!Array.isArray(lpContent) || lpContent.length !== 1) {
    return fail("bad_response");
  }
  const pos = asRecord(lpContent[0]);
  if (pos === null) {
    return fail("bad_response");
  }

  const selectedToken = pos["token"];
  const selectedLogprob = pos["logprob"];
  if (typeof selectedToken !== "string" || selectedToken !== content) {
    return fail("invalid_token");
  }
  if (typeof selectedLogprob !== "number" || !Number.isFinite(selectedLogprob) || selectedLogprob > 0) {
    return fail("bad_response");
  }
  if (!bytesMatchUtf8(pos["bytes"], selectedToken)) {
    return fail("invalid_token");
  }

  const topLogprobs = pos["top_logprobs"];
  if (!Array.isArray(topLogprobs) || topLogprobs.length < 1 || topLogprobs.length > LLAMA_MAX_OPTIONS) {
    return fail("bad_response");
  }

  const seen = new Map<string, number>();
  let observedMass = 0;

  for (const rawEntry of topLogprobs) {
    const entry = asRecord(rawEntry);
    if (entry === null) return fail("bad_response");
    const token = entry["token"];
    const logprob = entry["logprob"];
    if (typeof token !== "string" || typeof logprob !== "number" || !Number.isFinite(logprob) || logprob > 0) {
      return fail("bad_response");
    }
    if (!bytesMatchUtf8(entry["bytes"], token)) {
      return fail("bad_response");
    }
    if (seen.has(token)) {
      return fail("bad_response");
    }
    seen.set(token, logprob);
    observedMass += Math.exp(logprob);
  }

  if (!Number.isFinite(observedMass) || observedMass > 1 + OBSERVED_MASS_TOLERANCE) {
    return fail("invalid_distribution");
  }

  const selectedTopLp = seen.get(selectedToken);
  if (selectedTopLp === undefined || Math.abs(selectedTopLp - selectedLogprob) > OBSERVED_MASS_TOLERANCE) {
    return fail("bad_response");
  }

  // Every allowed letter MUST appear in top_logprobs — never invent a floor or zero.
  const allowedLogprobs: number[] = [];
  for (const letter of allowedLetters) {
    const lp = seen.get(letter);
    if (lp === undefined) {
      return fail("missing_label");
    }
    allowedLogprobs.push(lp);
  }

  const maxAllowedLp = Math.max(...allowedLogprobs);
  // Selected token must lie in the argmax set of the allowed alphabet (temperature=0).
  if (maxAllowedLp - selectedTopLp > OBSERVED_MASS_TOLERANCE) {
    return fail("invalid_token");
  }

  // Exact logsumexp normalization over the allowed alphabet.
  let sumExpShifted = 0;
  for (const lp of allowedLogprobs) {
    sumExpShifted += Math.exp(lp - maxAllowedLp);
  }
  const logZ = maxAllowedLp + Math.log(sumExpShifted);
  const allowedTokenMass = Math.exp(logZ);

  if (!Number.isFinite(allowedTokenMass) || allowedTokenMass <= 0 || allowedTokenMass > 1 + OBSERVED_MASS_TOLERANCE) {
    return fail("invalid_distribution");
  }

  const probabilities: Record<string, number> = {};
  for (let i = 0; i < allowedLetters.length; i += 1) {
    const letter = allowedLetters[i]!;
    const key = letterToKey[letter]!;
    const p = Math.exp(allowedLogprobs[i]! - logZ);
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      return fail("invalid_distribution");
    }
    probabilities[key] = p;
  }

  const diag: Good = {
    ...timing,
    evidence: {
      kind: "token",
      allowedTokenMass,
      selected: content,
      topCount: topLogprobs.length,
    },
  };

  return {
    observation: {
      kind: "distribution",
      probabilities,
      diag,
    },
  };
}

const SYSTEMIC_STOP_CODES: ReadonlySet<Failure> = new Set<Failure>([
  "transport",
  "timeout",
  "unavailable",
  "unauthorized",
  "model_mismatch",
  "protocol_mismatch",
  "context_overflow",
]);

export type LlamaServerEngineOptions = Endpoint & {
  readonly template: "qev-labels-v2";
  readonly vision: boolean;
};

/**
 * Creates a `llama-server` decision engine using the canonical `qev-labels-v2`
 * shared-prefix template and strict single-token logprobs decoding.
 */
export function llamaServerDecisionEngine(options: LlamaServerEngineOptions): Engine {
  validateEngineConfig(options);
  if (options.template !== "qev-labels-v2") {
    throw new TypeError(`unsupported llama-server template: ${String(options.template)}`);
  }
  if (typeof options.vision !== "boolean") {
    throw new TypeError("llamaServerDecisionEngine requires boolean vision flag");
  }

  const baseUrl = validateEndpointUrl(options.baseUrl);
  const endpointUrl = `${baseUrl}/v1/chat/completions`;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const config = Object.freeze({
    id: options.id,
    model: options.model,
    revision: options.revision,
    maxInFlight: options.maxInFlight,
    timeoutMs: options.timeoutMs,
    maxStateBytes: options.maxStateBytes,
    contextTokens: options.contextTokens,
  });

  const capabilities = Object.freeze({
    types: Object.freeze(["noul", "choice", "score"] as const),
    images: options.vision,
    maxOptions: LLAMA_MAX_OPTIONS,
    maxQuestions: LLAMA_MAX_QUESTIONS,
  });

  return {
    config,
    provider: "llama-server",
    dispatch: "per-question",
    capabilities,
    async evaluate(batch: Batch, signal: AbortSignal): Promise<Observations> {
      const batchStart = performance.now();

      // Compile all prompts up front and verify full context budget before any network call.
      const compiled: Array<{ readonly key: string; readonly rendered: RenderedQevPrompt }> = [];
      let maxPromptBytes = 0;
      for (const entry of batch.questions) {
        const rendered = renderQevLabelsV2(batch.stateJson, entry.question);
        const promptBytes =
          Buffer.byteLength(rendered.system, "utf8") + Buffer.byteLength(rendered.userText, "utf8");
        if (promptBytes > maxPromptBytes) maxPromptBytes = promptBytes;
        const estimated = estimatePromptTokens(promptBytes, batch.images.length);
        if (estimated > config.contextTokens) {
          return {
            kind: "request_error",
            requests: 0,
            diag: {
              code: "context_overflow",
              ms: elapsedSince(batchStart),
              totalBytes: promptBytes,
              readHint: `Prompt exceeds contextTokens budget (${String(config.contextTokens)}) for ${batch.name}`,
            },
          };
        }
        compiled.push({ key: entry.key, rendered });
      }

      // Resolve credential once for the batch (without leaking it on error).
      const auth = await resolveAuthHeader(options.credential);
      if (!auth.ok) {
        return {
          kind: "request_error",
          requests: 0,
          diag: { code: "unauthorized", ms: elapsedSince(batchStart) },
        };
      }

      // Pre-encode image data URLs once so every branch sends identical prefix bytes.
      const imageParts =
        batch.images.length === 0
          ? undefined
          : batch.images.map((img) => ({
              type: "image_url" as const,
              image_url: { url: `data:${img.mime};base64,${Buffer.from(img.bytes).toString("base64")}` },
            }));

      const items: Array<{ readonly key: string; readonly observation: Observation }> = [];
      let requests = 0;

      for (let i = 0; i < compiled.length; i += 1) {
        const { key, rendered } = compiled[i]!;

        if (signal.aborted) {
          if (i === 0) {
            return {
              kind: "request_error",
              requests,
              diag: { code: "timeout", ms: elapsedSince(batchStart) },
            };
          }
          for (let j = i; j < compiled.length; j += 1) {
            items.push({
              key: compiled[j]!.key,
              observation: {
                kind: "abstain",
                diag: { code: "deadline_exhausted", ms: elapsedSince(batchStart) },
              },
            });
          }
          break;
        }

        const userContent =
          imageParts === undefined
            ? rendered.userText
            : [...imageParts, { type: "text" as const, text: rendered.userText }];

        const payload = JSON.stringify({
          model: config.model,
          messages: [
            { role: "system", content: rendered.system },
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

        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json",
          ...(auth.header === undefined ? {} : { authorization: auth.header }),
        };

        const reqStart = performance.now();
        requests += 1;

        let response: Response;
        try {
          response = await fetchFn(endpointUrl, {
            method: "POST",
            headers,
            body: payload,
            redirect: "error",
            signal,
          });
        } catch (error) {
          const code: Failure = signal.aborted || isAbortError(error) ? "timeout" : "transport";
          const diag: Bad = { code, ms: elapsedSince(reqStart) };
          if (i === 0) {
            return { kind: "request_error", requests, diag };
          }
          items.push({ key, observation: { kind: "abstain", diag } });
          const remainingCode: Failure = code === "timeout" ? "deadline_exhausted" : code;
          for (let j = i + 1; j < compiled.length; j += 1) {
            items.push({
              key: compiled[j]!.key,
              observation: { kind: "abstain", diag: { code: remainingCode, ms: 0 } },
            });
          }
          break;
        }

        let bodyResult: Awaited<ReturnType<typeof readLimitedBody>>;
        try {
          bodyResult = await readLimitedBody(response, LLAMA_MAX_RESPONSE_BYTES);
        } catch (error) {
          const code: Failure = signal.aborted || isAbortError(error) ? "timeout" : "transport";
          const diag: Bad = { code, ms: elapsedSince(reqStart), httpStatus: response.status };
          if (i === 0) {
            return { kind: "request_error", requests, diag };
          }
          items.push({ key, observation: { kind: "abstain", diag } });
          const remainingCode: Failure = code === "timeout" ? "deadline_exhausted" : code;
          for (let j = i + 1; j < compiled.length; j += 1) {
            items.push({
              key: compiled[j]!.key,
              observation: { kind: "abstain", diag: { code: remainingCode, ms: 0 } },
            });
          }
          break;
        }

        const reqMs = elapsedSince(reqStart);

        if (!bodyResult.ok) {
          const diag: Bad = {
            code: "bad_response",
            ms: reqMs,
            httpStatus: response.status,
            totalBytes: bodyResult.totalBytes,
            limitBytes: bodyResult.limitBytes,
          };
          items.push({ key, observation: { kind: "abstain", diag } });
          continue;
        }

        if (!response.ok) {
          const code = classifyHttpError(response.status, bodyResult.text);
          const diag: Bad = { code, ms: reqMs, httpStatus: response.status };
          if (SYSTEMIC_STOP_CODES.has(code)) {
            if (i === 0) {
              return { kind: "request_error", requests, diag };
            }
            items.push({ key, observation: { kind: "abstain", diag } });
            const remainingCode: Failure = code === "timeout" ? "deadline_exhausted" : code;
            for (let j = i + 1; j < compiled.length; j += 1) {
              items.push({
                key: compiled[j]!.key,
                observation: { kind: "abstain", diag: { code: remainingCode, ms: 0 } },
              });
            }
            break;
          }
          items.push({ key, observation: { kind: "abstain", diag } });
          continue;
        }

        const decoded = decodeLlamaSingleToken(
          bodyResult.text,
          config.model,
          config.contextTokens,
          rendered.allowedLetters,
          rendered.letterToKey,
          reqMs,
          response.status,
        );

        if (decoded.systemic === true && decoded.observation.kind === "abstain") {
          const code = decoded.observation.diag.code;
          if (i === 0) {
            return { kind: "request_error", requests, diag: decoded.observation.diag };
          }
          items.push({ key, observation: decoded.observation });
          for (let j = i + 1; j < compiled.length; j += 1) {
            items.push({
              key: compiled[j]!.key,
              observation: { kind: "abstain", diag: { code, ms: 0 } },
            });
          }
          break;
        }

        items.push({ key, observation: decoded.observation });
      }

      return { kind: "branches", requests, items };
    },
  };
}
