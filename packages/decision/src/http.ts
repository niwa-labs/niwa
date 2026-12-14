/**
 * Shared HTTP validation, safe bounded body reading, error classification,
 * and token budget estimation for decision transport adapters.
 */

import type { EngineConfig } from "./engine.ts";
import type { Failure } from "./records.ts";

export function validatePositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

export function validateNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

export function validateEngineConfig(config: EngineConfig): EngineConfig {
  validateNonEmptyString(config.id, "engine.config.id");
  validateNonEmptyString(config.model, "engine.config.model");
  validateNonEmptyString(config.revision, "engine.config.revision");
  validatePositiveInt(config.maxInFlight, "engine.config.maxInFlight");
  validatePositiveInt(config.timeoutMs, "engine.config.timeoutMs");
  validatePositiveInt(config.maxStateBytes, "engine.config.maxStateBytes");
  validatePositiveInt(config.contextTokens, "engine.config.contextTokens");
  return config;
}

/**
 * Validates and normalizes an HTTP(S) base URL: rejects userinfo, query
 * strings, and fragments, and strips any trailing slash from the path.
 */
export function validateEndpointUrl(rawBaseUrl: string): string {
  validateNonEmptyString(rawBaseUrl, "endpoint.baseUrl");
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new TypeError(`endpoint.baseUrl is not a valid URL: ${JSON.stringify(rawBaseUrl)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`endpoint.baseUrl must use http or https protocol, got ${JSON.stringify(parsed.protocol)}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new TypeError("endpoint.baseUrl must not contain embedded userinfo credentials");
  }
  if (parsed.search !== "") {
    throw new TypeError("endpoint.baseUrl must not contain a query string");
  }
  if (parsed.hash !== "") {
    throw new TypeError("endpoint.baseUrl must not contain a URL fragment");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Validates an endpoint sub-path (e.g. `/v1/systemone`): must begin with `/`,
 * must not contain query, fragment, path traversal, whitespace, or control chars.
 */
export function validateEndpointPath(path: string): string {
  validateNonEmptyString(path, "endpoint.path");
  if (!path.startsWith("/")) {
    throw new TypeError(`endpoint.path must start with "/", got ${JSON.stringify(path)}`);
  }
  if (path.includes("?") || path.includes("#") || path.includes("..") || /[\s\x00-\x1f\x7f]/.test(path)) {
    throw new TypeError(`endpoint.path contains disallowed characters or traversal: ${JSON.stringify(path)}`);
  }
  return path;
}

/**
 * Resolves an optional async credential callback into an Authorization header
 * value without exposing the credential in any error message.
 */
export async function resolveAuthHeader(
  credential?: () => Promise<string>,
): Promise<{ readonly ok: true; readonly header?: string } | { readonly ok: false }> {
  if (credential === undefined) return { ok: true };
  let raw: unknown;
  try {
    raw = await credential();
  } catch {
    return { ok: false };
  }
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\r\n\x00]/.test(trimmed)) return { ok: false };
  const header = /^Bearer\s+/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
  return { ok: true, header };
}

/**
 * Reads a Fetch `Response` body with a strict UTF-8 byte cap, cancelling the
 * underlying stream immediately if the cap is exceeded and always releasing the reader.
 */
export async function readLimitedBody(
  response: Response,
  limitBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string; readonly bytes: number }
  | { readonly ok: false; readonly totalBytes: number; readonly limitBytes: number }
> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isInteger(declared) && declared > limitBytes) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, totalBytes: declared, limitBytes };
    }
  }

  const body = response.body;
  if (body === null) {
    return { ok: true, text: "", bytes: 0 };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        totalBytes += value.byteLength;
        if (totalBytes > limitBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, totalBytes, limitBytes };
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel.
    }
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
  return { ok: true, text, bytes: totalBytes };
}

const CONTEXT_OVERFLOW_PATTERN =
  /exceed_context_size|context_length_exceeded|exceeds the available context|maximum context length|n_ctx|prompt is too long|input is too long/i;
const MODEL_MISMATCH_PATTERN = /model.*not.*found|unknown model|invalid model|model_not_found/i;

/** Classifies a non-2xx HTTP status and body into a structured decision failure code. */
export function classifyHttpError(status: number, bodyText: string): Failure {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 408 || status === 504) return "timeout";
  if (status === 501) return "protocol_mismatch";
  if (status === 429 || (status >= 500 && status <= 599)) return "unavailable";
  if (CONTEXT_OVERFLOW_PATTERN.test(bodyText)) return "context_overflow";
  if (status === 413) return "context_overflow";
  if (status === 404) {
    return MODEL_MISMATCH_PATTERN.test(bodyText) ? "model_mismatch" : "protocol_mismatch";
  }
  if (MODEL_MISMATCH_PATTERN.test(bodyText)) return "model_mismatch";
  return "bad_response";
}

/**
 * Conservative local token estimate used for pre-flight context budget checks
 * when no server tokenizer is queried: ~3 UTF-8 bytes/token plus chat-template
 * overhead, 1-token output reserve, and 512 tokens per image.
 */
export function estimatePromptTokens(utf8Bytes: number, imageCount: number): number {
  return Math.ceil(utf8Bytes / 3) + 33 + imageCount * 512;
}

/** True when a thrown value represents an AbortError / cancellation. */
export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

export function createAbortError(message = "The operation was aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function elapsedSince(startMs: number): number {
  return Math.max(0, Math.round(performance.now() - startMs));
}
