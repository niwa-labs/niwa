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

/** A machine-readable failure reported by a harness for a turn. */
export const TurnFailureSchema = z.object({
  kind: TurnFailureKindSchema,
  retryAfterMs: z.number().int().nonnegative().optional(),
  code: z.string().min(1).max(CODE_MAX_LEN).optional(),
});
export type TurnFailure = z.output<typeof TurnFailureSchema>;

/** Build a normalized TurnFailure without carrying NaN delays or empty/overlong codes. */
export function turnFailure(
  kind: TurnFailureKind,
  options?: { readonly retryAfterMs?: number; readonly code?: string },
): TurnFailure {
  const rawDelay = options?.retryAfterMs;
  const retryAfterMs =
    rawDelay !== undefined && Number.isFinite(rawDelay) ? Math.max(0, Math.round(rawDelay)) : undefined;
  const trimmedCode = options?.code?.trim();
  const code = trimmedCode ? trimmedCode.slice(0, CODE_MAX_LEN) : undefined;
  return {
    kind,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(code === undefined ? {} : { code }),
  };
}

/** Classify a numeric HTTP status code into a structured TurnFailure. */
export function classifyHttpStatus(
  status: number,
  options?: { readonly retryable?: boolean; readonly retryAfterMs?: number; readonly code?: string },
): TurnFailure | undefined {
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  const code = options?.code ?? `http:${status}`;
  if (status === 429) {
    return options?.retryable === false
      ? turnFailure("provider", { code })
      : turnFailure("rate-limit", { retryAfterMs: options?.retryAfterMs, code });
  }
  if (status === 401 || status === 403) return turnFailure("auth", { code });
  if (status === 402) return turnFailure("quota", { code });
  if (status === 413) return turnFailure("context-limit", { code });
  if (status === 503 || status === 529) {
    return options?.retryable === false
      ? turnFailure("provider", { code })
      : turnFailure("overloaded", { retryAfterMs: options?.retryAfterMs, code });
  }
  if (status === 500 || status === 502 || status === 504) {
    return options?.retryable === false
      ? turnFailure("provider", { code })
      : turnFailure("transient", { retryAfterMs: options?.retryAfterMs, code });
  }
  if (status >= 400) return turnFailure("provider", { code });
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
