/**
 * live.ts — SSE live staleness channel (`GET /api/live`) for Cockpit and trusted screens.
 *
 * Implements Astra §2.3:
 * - Multiplexes scoped `surface.live:<kind>:<id>` staleness notices over SSE.
 * - Supports up to 32 visible detail topic keys per client (`?topics=a,b,...`).
 * - Coalesces outbound queue overflows into a single `reset` event.
 * - Immediately emits `revoked` and terminates the stream on grant revocation.
 */

import { principalOf, type LiveFrame } from "@niwa-labs/core";
import type { LiveSubscription, NiwaApi } from "@niwa-labs/client";
import { surfaceLiveChannel } from "@niwa-labs/surface/contract";

import { isDenied } from "./denial.ts";
import { viewerOf } from "./viewer.ts";

/** Maximum visible detail keys a single `/api/live` client may subscribe to simultaneously (Astra §2.3). */
export const MAX_LIVE_TOPICS = 32;

/** Maximum queued events before coalescing into a single `reset` event. */
const MAX_QUEUED_EVENTS = 128;

export interface LiveStreamOptions {
  readonly api: NiwaApi;
  readonly clientId: string;
  readonly streams: Set<() => void>;
  readonly sseType: string;
  readonly securityHeaders: Readonly<Record<string, string>>;
}

function parseTopics(raw: string | null): readonly string[] | "too-many" | "invalid" {
  if (raw === null || raw.trim() === "") return [];
  const items = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const unique = [...new Set(items)];
  if (unique.length > MAX_LIVE_TOPICS) return "too-many";
  for (const topic of unique) {
    if (topic.length > 128 || /[\0\r\n\s]/.test(topic)) return "invalid";
  }
  return unique;
}

function isRevokedFrame(data: unknown): boolean {
  return data !== null && typeof data === "object" && (data as { revoked?: unknown }).revoked === true;
}

/**
 * Serve `GET /api/live`: scoped live staleness SSE stream for the authenticated viewer.
 */
export async function liveStreamResponse(
  options: LiveStreamOptions,
  request: Request,
  url: URL,
): Promise<Response> {
  const { api, clientId, streams, sseType, securityHeaders } = options;

  if (request.method !== "GET") {
    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET", "content-type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }

  const topics = parseTopics(url.searchParams.get("topics"));
  if (topics === "too-many") {
    return new Response(`at most ${String(MAX_LIVE_TOPICS)} live topics may be subscribed at once`, {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }
  if (topics === "invalid") {
    return new Response("invalid live topic", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }

  const viewer = await viewerOf(api, clientId);
  const rawPrincipal = viewer.principal ?? { kind: (viewer.owner ? "owner" : "client") as "owner" | "client", id: viewer.id };
  const primaryChannel = surfaceLiveChannel(principalOf(rawPrincipal.kind, rawPrincipal.id));

  const subscriptions: Array<{ readonly topic: string; readonly sub: LiveSubscription }> = [];
  const subscribeChannel = async (channel: string, required: boolean): Promise<boolean> => {
    const sub = api.live.subscribe(channel);
    try {
      await sub.ready;
      subscriptions.push({ topic: channel, sub });
      return true;
    } catch (error) {
      void sub.return?.().catch(() => undefined);
      if (required && isDenied(error)) throw error;
      return false;
    }
  };

  await subscribeChannel(primaryChannel, true);
  for (const topic of topics) {
    if (topic === primaryChannel) continue;
    // Only allow safe scoped topic prefixes (`surface.live:*` is owned by principal; detail keys like `session:*` / `app:*`).
    if (topic.startsWith("surface.live:") && topic !== primaryChannel) continue;
    await subscribeChannel(topic, false);
  }

  const encoder = new TextEncoder();
  let closed = false;
  let end = (_close = true): void => undefined;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let queued = 0;
      let overflowed = false;

      const writeChunk = (chunk: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          end(false);
        }
      };

      const enqueueNotice = (eventName: string, payload: unknown): void => {
        if (closed) return;
        if (eventName === "revoked") {
          writeChunk(`event: revoked\ndata: ${JSON.stringify(payload)}\n\n`);
          end(true);
          return;
        }
        queued += 1;
        if (queued > MAX_QUEUED_EVENTS) {
          if (!overflowed) {
            overflowed = true;
            writeChunk(`event: reset\ndata: ${JSON.stringify({ topic: primaryChannel, reset: true, at: Date.now() })}\n\n`);
          }
          return;
        }
        writeChunk(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        // Reset counter once flushed to stream buffer.
        queueMicrotask(() => {
          queued = Math.max(0, queued - 1);
          if (queued === 0) overflowed = false;
        });
      };

      const heartbeat = setInterval(() => {
        writeChunk(": ping\n\n");
      }, 15_000);

      end = (close = true) => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        streams.delete(end);
        for (const { sub } of subscriptions) {
          void sub.return?.().catch(() => undefined);
        }
        if (close) {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        }
      };

      streams.add(end);
      writeChunk(`: connected ${primaryChannel}\n\n`);
      writeChunk(
        `event: ready\ndata: ${JSON.stringify({ channel: primaryChannel, topics: subscriptions.map((s) => s.topic), at: Date.now() })}\n\n`,
      );

      for (const { topic, sub } of subscriptions) {
        void (async () => {
          try {
            for (;;) {
              const next = await sub.next();
              if (closed || next.done === true) break;
              const frame: LiveFrame = next.value;
              const data = frame.data;
              if (isRevokedFrame(data)) {
                enqueueNotice("revoked", {
                  topic,
                  revoked: true,
                  at: Date.now(),
                  ...(typeof (data as { policy?: unknown }).policy === "string"
                    ? { policy: (data as { policy: string }).policy }
                    : {}),
                });
                return;
              }
              const notice =
                data !== null && typeof data === "object"
                  ? { topic, at: Date.now(), ...(data as Record<string, unknown>) }
                  : { topic, at: Date.now(), value: data };
              enqueueNotice("live", notice);
            }
          } catch (error) {
            if (!closed && isDenied(error)) {
              enqueueNotice("revoked", { topic, revoked: true, at: Date.now() });
            }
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
