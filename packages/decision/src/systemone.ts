/**
 * Native single-batch decision engine adapter over a pluggable `SystemOneCodec`.
 *
 * Owns URL validation, credential injection, strict response byte limits,
 * duplicate-key JSON rejection, cancellation, and native evidence enforcement
 * without baking in any proprietary vendor wire dialect.
 */

import type { Batch, Endpoint, Engine, Observation, Observations, SystemOneCodec } from "./engine.ts";
import {
  classifyHttpError,
  elapsedSince,
  estimatePromptTokens,
  isAbortError,
  readLimitedBody,
  resolveAuthHeader,
  validateEndpointPath,
  validateEndpointUrl,
  validateEngineConfig,
  validateNonEmptyString,
  validatePositiveInt,
} from "./http.ts";
import { parseJsonStrict } from "./json.ts";
import type { Failure, Timing } from "./records.ts";

export const SYSTEMONE_MAX_RESPONSE_BYTES = 524_288; // 512 KiB

export type SystemOneEngineOptions = Endpoint & {
  readonly path: string;
  readonly codec: SystemOneCodec;
};

function validateCodec(codec: SystemOneCodec): void {
  if (typeof codec !== "object" || codec === null) {
    throw new TypeError("systemOneDecisionEngine requires a SystemOneCodec");
  }
  validateNonEmptyString(codec.dialect, "codec.dialect");
  if (typeof codec.encode !== "function" || typeof codec.decode !== "function") {
    throw new TypeError("SystemOneCodec must provide encode() and decode() functions");
  }
  const caps = codec.capabilities;
  if (typeof caps !== "object" || caps === null || !Array.isArray(caps.types) || caps.types.length === 0) {
    throw new TypeError("SystemOneCodec.capabilities.types must be a non-empty array");
  }
  if (typeof caps.images !== "boolean") {
    throw new TypeError("SystemOneCodec.capabilities.images must be a boolean");
  }
  validatePositiveInt(caps.maxOptions, "codec.capabilities.maxOptions");
  validatePositiveInt(caps.maxQuestions, "codec.capabilities.maxQuestions");
}

function sanitizeCodecObservations(
  decoded: unknown,
  dialect: string,
  timing: Timing,
): Observations {
  if (typeof decoded !== "object" || decoded === null) {
    return {
      kind: "request_error",
      requests: 1,
      timing,
      diag: { ...timing, code: "bad_response" },
    };
  }
  const record = decoded as Record<string, unknown>;
  if (record["kind"] === "request_error") {
    const diag = record["diag"];
    if (typeof diag !== "object" || diag === null || typeof (diag as Record<string, unknown>)["code"] !== "string") {
      return {
        kind: "request_error",
        requests: 1,
        timing,
        diag: { ...timing, code: "bad_response" },
      };
    }
    return {
      kind: "request_error",
      requests: 1,
      timing,
      diag: diag as Extract<Observations, { kind: "request_error" }>["diag"],
    };
  }

  if (record["kind"] !== "branches" || !Array.isArray(record["items"])) {
    return {
      kind: "request_error",
      requests: 1,
      timing,
      diag: { ...timing, code: "bad_response" },
    };
  }

  const items: Array<{ readonly key: string; readonly observation: Observation }> = [];
  for (const rawItem of record["items"]) {
    if (typeof rawItem !== "object" || rawItem === null) {
      return {
        kind: "request_error",
        requests: 1,
        timing,
        diag: { ...timing, code: "bad_response" },
      };
    }
    const item = rawItem as Record<string, unknown>;
    if (typeof item["key"] !== "string" || typeof item["observation"] !== "object" || item["observation"] === null) {
      return {
        kind: "request_error",
        requests: 1,
        timing,
        diag: { ...timing, code: "bad_response" },
      };
    }
    const obs = item["observation"] as Observation;
    if (obs.kind === "distribution") {
      if (obs.diag.evidence.kind !== "native" || obs.diag.evidence.dialect !== dialect) {
        items.push({
          key: item["key"],
          observation: {
            kind: "abstain",
            diag: { ...timing, code: "protocol_mismatch" },
          },
        });
        continue;
      }
      items.push({ key: item["key"], observation: obs });
    } else if (obs.kind === "abstain") {
      items.push({ key: item["key"], observation: obs });
    } else {
      return {
        kind: "request_error",
        requests: 1,
        timing,
        diag: { ...timing, code: "bad_response" },
      };
    }
  }

  return {
    kind: "branches",
    requests: 1,
    timing,
    items,
  };
}

/**
 * Creates a single-HTTP-batch native decision engine backed by a verified
 * `SystemOneCodec`.
 */
export function systemOneDecisionEngine(options: SystemOneEngineOptions): Engine {
  validateEngineConfig(options);
  validateCodec(options.codec);
  const baseUrl = validateEndpointUrl(options.baseUrl);
  const path = validateEndpointPath(options.path);
  const endpointUrl = `${baseUrl}${path}`;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const codec = options.codec;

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
    types: Object.freeze([...codec.capabilities.types]),
    images: codec.capabilities.images,
    maxOptions: codec.capabilities.maxOptions,
    maxQuestions: codec.capabilities.maxQuestions,
  });

  return {
    config,
    provider: "systemone",
    dispatch: "batch",
    capabilities,
    async evaluate(batch: Batch, signal: AbortSignal): Promise<Observations> {
      const start = performance.now();

      // Pre-flight context budget check over serialized state + question instructions.
      let totalQuestionBytes = 0;
      for (const q of batch.questions) {
        totalQuestionBytes += Buffer.byteLength(JSON.stringify(q.question), "utf8");
      }
      const totalBytes = Buffer.byteLength(batch.stateJson, "utf8") + totalQuestionBytes;
      if (estimatePromptTokens(totalBytes, batch.images.length) > config.contextTokens) {
        return {
          kind: "request_error",
          requests: 0,
          diag: {
            code: "context_overflow",
            ms: elapsedSince(start),
            totalBytes,
            readHint: `Batch payload exceeds contextTokens budget (${String(config.contextTokens)}) for ${batch.name}`,
          },
        };
      }

      let encodedPayload: string;
      try {
        const encoded = codec.encode(batch);
        const text = JSON.stringify(encoded);
        if (typeof text !== "string") {
          return {
            kind: "request_error",
            requests: 0,
            diag: { code: "bad_response", ms: elapsedSince(start) },
          };
        }
        encodedPayload = text;
      } catch {
        return {
          kind: "request_error",
          requests: 0,
          diag: { code: "bad_response", ms: elapsedSince(start) },
        };
      }

      const auth = await resolveAuthHeader(options.credential);
      if (!auth.ok) {
        return {
          kind: "request_error",
          requests: 0,
          diag: { code: "unauthorized", ms: elapsedSince(start) },
        };
      }

      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
        ...(auth.header === undefined ? {} : { authorization: auth.header }),
      };

      const reqStart = performance.now();
      let response: Response;
      try {
        response = await fetchFn(endpointUrl, {
          method: "POST",
          headers,
          body: encodedPayload,
          redirect: "error",
          signal,
        });
      } catch (error) {
        const code: Failure = signal.aborted || isAbortError(error) ? "timeout" : "transport";
        return {
          kind: "request_error",
          requests: 1,
          diag: { code, ms: elapsedSince(reqStart) },
        };
      }

      let bodyResult: Awaited<ReturnType<typeof readLimitedBody>>;
      try {
        bodyResult = await readLimitedBody(response, SYSTEMONE_MAX_RESPONSE_BYTES);
      } catch (error) {
        const code: Failure = signal.aborted || isAbortError(error) ? "timeout" : "transport";
        return {
          kind: "request_error",
          requests: 1,
          diag: { code, ms: elapsedSince(reqStart), httpStatus: response.status },
        };
      }

      const reqMs = elapsedSince(reqStart);
      const timing: Timing = { ms: reqMs, httpStatus: response.status };

      if (!bodyResult.ok) {
        return {
          kind: "request_error",
          requests: 1,
          timing,
          diag: {
            ...timing,
            code: "bad_response",
            totalBytes: bodyResult.totalBytes,
            limitBytes: bodyResult.limitBytes,
          },
        };
      }

      if (!response.ok) {
        const code = classifyHttpError(response.status, bodyResult.text);
        return {
          kind: "request_error",
          requests: 1,
          timing,
          diag: { ...timing, code },
        };
      }

      let parsedBody: unknown;
      try {
        parsedBody = parseJsonStrict(bodyResult.text);
      } catch {
        return {
          kind: "request_error",
          requests: 1,
          timing,
          diag: { ...timing, code: "bad_response" },
        };
      }

      let decoded: unknown;
      try {
        decoded = codec.decode(parsedBody, batch, timing);
      } catch {
        return {
          kind: "request_error",
          requests: 1,
          timing,
          diag: { ...timing, code: "bad_response" },
        };
      }

      return sanitizeCodecObservations(decoded, codec.dialect, timing);
    },
  };
}
