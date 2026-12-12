/**
 * session-stream.ts — SSE stream for live session updates (`GET /api/sessions/<id>/stream`).
 *
 * Combines matching `session.*` journal records (resolving both Niwa session id `s-...` and
 * `<harness> <native>` ref) with live unrecorded frames from `api.live.subscribe("session:<id>")`
 * when the connection's grant permits live subscriptions.
 */

import { actionName, recordTypeName, seq } from "@niwa-labs/core";
import type { LiveFrame, Seq, StoredRecord } from "@niwa-labs/core";
import { RECORDS_READ_ACTION } from "@niwa-labs/client";
import type { LiveSubscription, NiwaApi } from "@niwa-labs/client";

import { isDenied } from "./denial.ts";

const SESSION_STREAM_RE = /^\/api\/sessions\/([^/]+)\/stream$/;
const SESSION_RECORD_FAMILY = recordTypeName("session.*");

export interface SessionStreamOptions {
  readonly api: NiwaApi;
  readonly streams: Set<() => void>;
  readonly sseType: string;
  readonly securityHeaders: Readonly<Record<string, string>>;
}

function parsePosition(value: string): Seq | undefined {
  const num = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(num) ? seq(num) : undefined;
}

async function currentJournalEnd(api: NiwaApi): Promise<Seq> {
  try {
    const read = await api.call(RECORDS_READ_ACTION, { tail: 1 });
    const next = (read as { next?: unknown }).next;
    return typeof next === "number" && Number.isSafeInteger(next) && next >= 0 ? seq(next) : seq(0);
  } catch (error) {
    if (isDenied(error)) throw error;
    return seq(0);
  }
}

async function resolveSessionAliases(api: NiwaApi, sessionId: string): Promise<Set<string>> {
  const aliases = new Set<string>([sessionId]);
  try {
    const info = (await api.call(actionName("session.get"), { id: sessionId })) as { id?: unknown; ref?: unknown } | null;
    if (typeof info?.id === "string" && info.id.length > 0) aliases.add(info.id);
    if (typeof info?.ref === "string" && info.ref.length > 0) aliases.add(info.ref);
  } catch (error) {
    if (isDenied(error)) throw error;
    // Session may not exist yet or `session.get` may not be installed.
  }
  return aliases;
}

function matchesSessionRecord(record: StoredRecord, aliases: Set<string>): boolean {
  const data = record.data as { id?: unknown; session?: unknown } | null;
  if (data === null || typeof data !== "object") return false;
  const dataId = typeof data.id === "string" ? data.id : undefined;
  const dataSession = typeof data.session === "string" ? data.session : undefined;
  if (record.type === "session.started" && dataId !== undefined && aliases.has(dataId) && dataSession !== undefined) {
    aliases.add(dataSession);
  }
  return (dataId !== undefined && aliases.has(dataId)) || (dataSession !== undefined && aliases.has(dataSession));
}

/**
 * Handle `GET /api/sessions/<id>/stream`.
 * Returns `undefined` when the request path does not match this route.
 */
export async function sessionStreamResponse(
  options: SessionStreamOptions,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const match = SESSION_STREAM_RE.exec(url.pathname);
  if (match === null) return undefined;

  const { api, streams, sseType, securityHeaders } = options;

  if (request.method !== "GET") {
    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET", "content-type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }

  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]!);
  } catch {
    return new Response("invalid session id", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }
  if (sessionId.length === 0 || /[\0\r\n]/.test(sessionId)) {
    return new Response("invalid session id", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }

  const rawAfter = request.headers.get("last-event-id") ?? url.searchParams.get("after");
  let from: Seq;
  if (rawAfter !== null) {
    const parsed = parsePosition(rawAfter);
    if (parsed === undefined) {
      return new Response("invalid journal cursor", {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8", ...securityHeaders },
      });
    }
    from = parsed;
  } else {
    from = await currentJournalEnd(api);
  }

  const aliases = await resolveSessionAliases(api, sessionId);
  const feed = api.records.since({ types: [SESSION_RECORD_FAMILY], from });
  const recordIterator = feed[Symbol.asyncIterator]();
  try {
    await feed.ready;
  } catch (error) {
    void recordIterator.return?.().catch(() => undefined);
    throw error;
  }

  let liveSub: LiveSubscription | undefined;
  if (!/\s/.test(sessionId)) {
    const sub = api.live.subscribe(`session:${sessionId}`);
    try {
      await sub.ready;
      liveSub = sub;
    } catch {
      void sub.return?.().catch(() => undefined);
    }
  }

  const encoder = new TextEncoder();
  let closed = false;
  let end = (_close = true): void => undefined;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (chunk: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          end(false);
        }
      };

      end = (close = true) => {
        if (closed) return;
        closed = true;
        streams.delete(end);
        void recordIterator.return?.().catch(() => undefined);
        void liveSub?.return?.().catch(() => undefined);
        if (close) {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        }
      };

      streams.add(end);
      enqueue(": connected\n\n");

      // Pump matching `session.*` journal records.
      void (async () => {
        try {
          for (;;) {
            const next = await recordIterator.next();
            if (closed || next.done === true) break;
            const record = next.value;
            if (!matchesSessionRecord(record, aliases)) continue;
            enqueue(`event: record\nid: ${record.seq}\ndata: ${JSON.stringify(record)}\n\n`);
          }
        } catch {
          // Record subscription closed or errored.
        } finally {
          end();
        }
      })();

      // Pump live unrecorded frames from `session:<id>`, when subscribed.
      if (liveSub !== undefined) {
        const activeLive = liveSub;
        void (async () => {
          try {
            for (;;) {
              const next = await activeLive.next();
              if (closed || next.done === true) break;
              const frame: LiveFrame = next.value;
              enqueue(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`);
            }
          } catch {
            // Live bus closed independently; keep record stream alive.
          }
        })();
      }
    },
    cancel() {
      end(false);
    },
  });

  return new Response(body, { headers: { "content-type": sseType, ...securityHeaders } });
}
