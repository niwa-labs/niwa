import { z } from "zod";

/** Machine-readable category of a failed turn across all harnesses. */
export const TurnFailureKindSchema = z.enum([
  "rate-limit",
  "overloaded",
  "auth",
  "quota",
  "context-limit",
  "provider",
  "harness",
  "transient",
  "box-refused",
]);
export type TurnFailureKind = z.output<typeof TurnFailureKindSchema>;

const CODE_MAX_LEN = 120;
const LIMIT_ID_MAX_LEN = 120;
const LIMIT_SOURCE_MAX_LEN = 80;
const LIMIT_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,79}$/i;

/** Category of provider/upstream limit evidence attached to a turn failure. */
export const TurnFailureLimitClassSchema = z.enum(["quota", "burst", "overload", "unknown"]);
export type TurnFailureLimitClass = z.output<typeof TurnFailureLimitClassSchema>;

/** Scope to which provider/upstream limit evidence applies. */
export const TurnFailureLimitScopeSchema = z.enum(["account", "model", "request"]);
export type TurnFailureLimitScope = z.output<typeof TurnFailureLimitScopeSchema>;

/** Confidence level of provider/upstream limit evidence. */
export const TurnFailureLimitConfidenceSchema = z.enum(["verified", "hint", "unverified"]);
export type TurnFailureLimitConfidence = z.output<typeof TurnFailureLimitConfidenceSchema>;

/** Allowlisted symbolic limit evidence metadata (never raw provider bodies). */
export const TurnFailureLimitSchema = z.object({
  class: TurnFailureLimitClassSchema,
  scope: TurnFailureLimitScopeSchema,
  resetAtMs: z.number().int().nonnegative().optional(),
  observedAtMs: z.number().int().nonnegative(),
  source: z
    .string()
    .min(1)
    .max(LIMIT_SOURCE_MAX_LEN)
    .regex(LIMIT_SOURCE_PATTERN, "limit source must be a compact symbolic identifier"),
  limitId: z.string().min(1).max(LIMIT_ID_MAX_LEN).optional(),
  remaining: z.number().nonnegative().nullable().optional(),
  unit: z.string().min(1).max(64).optional(),
  confidence: TurnFailureLimitConfidenceSchema.optional(),
});
export type TurnFailureLimit = z.output<typeof TurnFailureLimitSchema>;

/**
 * Delivery progress provenance when a turn fails, used to determine safe resend/continuation.
 *
 * - `delivered`: a live harness ran the turn and its own protocol settled it as failed (a stop
 *   reason that is not a completion, an error answer of the agent, a native turn marked failed or
 *   aborted). The prompt was taken in and the turn is over: its side effects, if any, are final.
 */
export const TurnFailureDeliverySchema = z.enum([
  "not-sent",
  "rejected",
  "checkpoint",
  "delivered",
  "interrupted",
  "unknown",
]);
export type TurnFailureDelivery = z.output<typeof TurnFailureDeliverySchema>;

/** A machine-readable failure reported by a harness for a turn. */
export const TurnFailureSchema = z.object({
  kind: TurnFailureKindSchema,
  retryAfterMs: z.number().int().nonnegative().optional(),
  code: z.string().min(1).max(CODE_MAX_LEN).optional(),
  retryable: z.boolean().optional(),
  limit: TurnFailureLimitSchema.optional(),
  delivery: TurnFailureDeliverySchema.optional(),
});
export type TurnFailure = z.output<typeof TurnFailureSchema>;

function sanitizeLimit(raw: TurnFailureLimit | undefined): TurnFailureLimit | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isFinite(raw.observedAtMs) || raw.observedAtMs < 0) return undefined;
  const source = raw.source.trim();
  if (!LIMIT_SOURCE_PATTERN.test(source)) return undefined;
  const observedAtMs = Math.round(raw.observedAtMs);
  const resetAtMs =
    raw.resetAtMs !== undefined && Number.isFinite(raw.resetAtMs) && raw.resetAtMs >= 0
      ? Math.round(raw.resetAtMs)
      : undefined;
  const trimmedLimitId = raw.limitId?.trim();
  const limitId = trimmedLimitId ? trimmedLimitId.slice(0, LIMIT_ID_MAX_LEN) : undefined;
  const remaining =
    raw.remaining === null
      ? null
      : raw.remaining !== undefined && Number.isFinite(raw.remaining) && raw.remaining >= 0
        ? raw.remaining
        : undefined;
  const trimmedUnit = raw.unit?.trim();
  const unit = trimmedUnit ? trimmedUnit.slice(0, 64) : undefined;
  return {
    class: raw.class,
    scope: raw.scope,
    ...(resetAtMs === undefined ? {} : { resetAtMs }),
    observedAtMs,
    source,
    ...(limitId === undefined ? {} : { limitId }),
    ...(remaining === undefined ? {} : { remaining }),
    ...(unit === undefined ? {} : { unit }),
    ...(raw.confidence === undefined ? {} : { confidence: raw.confidence }),
  };
}

/** Build a normalized TurnFailure without carrying NaN delays or empty/overlong codes. */
export function turnFailure(
  kind: TurnFailureKind,
  options?: {
    readonly retryAfterMs?: number;
    readonly code?: string;
    readonly retryable?: boolean;
    readonly limit?: TurnFailureLimit;
    readonly delivery?: TurnFailureDelivery;
  },
): TurnFailure {
  const rawDelay = options?.retryAfterMs;
  const retryAfterMs =
    rawDelay !== undefined && Number.isFinite(rawDelay) ? Math.max(0, Math.round(rawDelay)) : undefined;
  const trimmedCode = options?.code?.trim();
  const code = trimmedCode ? trimmedCode.slice(0, CODE_MAX_LEN) : undefined;
  const limit = sanitizeLimit(options?.limit);
  const delivery = options?.delivery;
  return {
    kind,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(code === undefined ? {} : { code }),
    ...(options?.retryable === undefined ? {} : { retryable: options.retryable }),
    ...(limit === undefined ? {} : { limit }),
    ...(delivery === undefined ? {} : { delivery }),
  };
}

/**
 * Mark a failure as `delivered`: a live harness ran the turn and its own protocol settled it as
 * failed. Only call this where the harness process itself said the turn was over; never for a
 * timeout, a lost connection, a process that died or an answer nobody could read. A failure that
 * already says how far it got (`not-sent`, `rejected`, `checkpoint`, ...) is left as it is.
 */
export function deliveredFailure(failure: TurnFailure): TurnFailure {
  return failure.delivery === undefined ? { ...failure, delivery: "delivered" } : failure;
}

/** Classify a numeric HTTP status code into a structured TurnFailure. */
export function classifyHttpStatus(
  status: number,
  options?: {
    readonly retryable?: boolean;
    readonly retryAfterMs?: number;
    readonly code?: string;
    readonly limit?: TurnFailureLimit;
    readonly delivery?: TurnFailureDelivery;
  },
): TurnFailure | undefined {
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  const code = options?.code ?? `http:${status}`;
  const delivery = options?.delivery;
  const limit = options?.limit;
  if (status === 429) {
    return options?.retryable === false
      ? turnFailure("provider", { code, ...(limit === undefined ? {} : { limit }), ...(delivery === undefined ? {} : { delivery }) })
      : turnFailure("rate-limit", { retryAfterMs: options?.retryAfterMs, code, ...(limit === undefined ? {} : { limit }), ...(delivery === undefined ? {} : { delivery }) });
  }
  if (status === 401 || status === 403) return turnFailure("auth", { code, ...(delivery === undefined ? {} : { delivery }) });
  if (status === 402) {
    const hasVerifiedReset = limit?.resetAtMs !== undefined;
    return turnFailure("quota", {
      code,
      ...(hasVerifiedReset && options?.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
      ...(limit === undefined ? {} : { limit }),
      ...(delivery === undefined ? {} : { delivery }),
    });
  }
  if (status === 413) return turnFailure("context-limit", { code, ...(delivery === undefined ? {} : { delivery }) });
  if (status === 503 || status === 529) {
    return options?.retryable === false
      ? turnFailure("provider", { code, ...(limit === undefined ? {} : { limit }), ...(delivery === undefined ? {} : { delivery }) })
      : turnFailure("overloaded", { retryAfterMs: options?.retryAfterMs, code, ...(limit === undefined ? {} : { limit }), ...(delivery === undefined ? {} : { delivery }) });
  }
  if (status === 500 || status === 502 || status === 504) {
    return options?.retryable === false
      ? turnFailure("provider", { code, ...(delivery === undefined ? {} : { delivery }) })
      : turnFailure("transient", { retryAfterMs: options?.retryAfterMs, code, ...(delivery === undefined ? {} : { delivery }) });
  }
  if (status >= 400) return turnFailure("provider", { code, ...(delivery === undefined ? {} : { delivery }) });
  return undefined;
}

const QUOTA_TAGS = new Set([
  "quota_exceeded",
  "insufficient_quota",
  "billing_error",
  "usage_limit_exceeded",
  "credit_limit_exceeded",
  "credits_required",
]);

const AUTH_TAGS = new Set([
  "authentication_failed",
  "authentication_error",
  "unauthorized",
  "auth_required",
  "invalid_api_key",
  "permission_denied",
]);

const RATE_LIMIT_TAGS = new Set([
  "rate_limit",
  "rate_limited",
  "rate_limit_exceeded",
  "model_rate_limited",
  "too_many_requests",
]);

const OVERLOADED_TAGS = new Set([
  "overloaded",
  "overloaded_error",
  "server_overloaded",
  "service_unavailable",
]);

const CONTEXT_LIMIT_TAGS = new Set([
  "context_window_exceeded",
  "context_length_exceeded",
  "model_context_window_exceeded",
  "request_too_large",
  "max_output_tokens",
]);

interface CollectedErrorFields {
  readonly tags: string[];
  readonly statuses: number[];
  retryable?: boolean;
  retryAfterMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectFields(raw: unknown, depth: number, out: CollectedErrorFields): void {
  if (!isPlainRecord(raw) || depth > 2) return;
  for (const key of ["providerErrorCode", "errorCode", "reason", "code", "type"] as const) {
    const val = raw[key];
    if (typeof val === "string" && val.trim() !== "") out.tags.push(val.trim());
  }
  for (const key of ["status", "statusCode", "httpStatusCode"] as const) {
    const val = raw[key];
    if (typeof val === "number" && Number.isInteger(val)) out.statuses.push(val);
  }
  if (out.retryable === undefined && typeof raw["retryable"] === "boolean") {
    out.retryable = raw["retryable"];
  }
  for (const key of ["retryAfterMs", "providerRetryAfterMs"] as const) {
    const val = raw[key];
    if (out.retryAfterMs === undefined && typeof val === "number" && Number.isFinite(val)) {
      out.retryAfterMs = val;
    }
  }
  for (const nested of ["attribution", "error", "data"] as const) {
    if (isPlainRecord(raw[nested])) collectFields(raw[nested], depth + 1, out);
  }
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/**
 * Inspect structured machine fields of a protocol error object (never regexing free-text `message`).
 * Returns `undefined` when no structured error classification applies.
 */
export function classifyStructuredError(raw: unknown, fallbackCode?: string): TurnFailure | undefined {
  const fields: CollectedErrorFields = { tags: [], statuses: [] };
  collectFields(raw, 0, fields);
  if (fields.tags.length === 0 && fields.statuses.length === 0) return undefined;

  const firstCode = fields.tags[0] ?? fallbackCode;
  for (const tag of fields.tags) {
    const norm = normalizeTag(tag);
    if (QUOTA_TAGS.has(norm)) return turnFailure("quota", { code: tag });
    if (AUTH_TAGS.has(norm)) return turnFailure("auth", { code: tag });
  }
  for (const tag of fields.tags) {
    const norm = normalizeTag(tag);
    if (RATE_LIMIT_TAGS.has(norm)) {
      return fields.retryable === false
        ? turnFailure("provider", { code: tag })
        : turnFailure("rate-limit", { retryAfterMs: fields.retryAfterMs, code: tag });
    }
    if (OVERLOADED_TAGS.has(norm)) {
      return fields.retryable === false
        ? turnFailure("provider", { code: tag })
        : turnFailure("overloaded", { retryAfterMs: fields.retryAfterMs, code: tag });
    }
    if (CONTEXT_LIMIT_TAGS.has(norm)) return turnFailure("context-limit", { code: tag });
  }
  for (const tag of fields.tags) {
    const httpMatch = /^HTTP_(\d{3})$/i.exec(tag);
    if (httpMatch?.[1] !== undefined) {
      const classified = classifyHttpStatus(Number(httpMatch[1]), {
        retryable: fields.retryable,
        retryAfterMs: fields.retryAfterMs,
        code: tag,
      });
      if (classified !== undefined) return classified;
    }
  }
  for (const status of fields.statuses) {
    const classified = classifyHttpStatus(status, {
      retryable: fields.retryable,
      retryAfterMs: fields.retryAfterMs,
      code: firstCode ?? `http:${status}`,
    });
    if (classified !== undefined) return classified;
  }
  return undefined;
}
