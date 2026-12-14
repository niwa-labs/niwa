/**
 * The history plugin: `history.list` of the sessions, `history.read` and `history.search` of a
 * transcript, and `history.watch` and `history.unwatch` over the reading sides of the
 * installations it is given. A watch writes what it learns as records (records.ts) and goes on after
 * a restart from where the last pause left it; the transcript itself is never written.
 *
 * A session niwa starts is watched by itself, from its `session.started`: its progress is written like
 * any other's, a long quiet is a pause and never a guessed end, and its `session.ended` is the exact
 * end. The plugin reads those records by their names, so it imports nothing of the sessions module.
 */

import { join } from "node:path";

import { action, actionRef, recordTypeName } from "@niwa-labs/core";
import { HISTORY_ACCELERATOR, plugin } from "@niwa-labs/plugin";
import type { HistoryAcceleratorOffer, Plugin, PluginApi, Subscriber } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";
import { HarnessInstanceRegistry, harnessId, requireAbility, sessionId } from "@niwa-labs/harness";
import type { SessionId } from "@niwa-labs/harness";
import { z } from "zod";

import { acquireHistoryIndex } from "./index-db.ts";
import type { HistoryIndex } from "./index-db.ts";
import { listSessions, readTranscript, readTranscriptRange, resolveRangeRef, searchSession, searchSessions } from "./read.ts";
import type { ReadingBinding } from "./read.ts";
import {
  GUESSED_SIGNALS,
  HISTORY_TYPES,
  HistorySessionEnded,
  HistorySessionPaused,
  HistorySessionSeen,
  HistorySessionUnwatched,
  SessionProgress,
  historyList,
  historyRead,
  historyReadRange,
  historySearch,
  historySignal,
  historyUnwatch,
  historyWatch,
} from "./records.ts";
import type { EndSignal } from "./records.ts";
import { HISTORY_MIGRATIONS, HistoryStore } from "./store.ts";
import type { WatchStanding } from "./store.ts";
import { createHistorySurface } from "./surface.ts";
import { DEFAULT_WATCH_TIMING, SYSTEM_CLOCK, watchSession } from "./watch.ts";
import type { WatchClock, WatchTiming } from "./watch.ts";

export interface HistoryOptions {
  /**
   * The installations whose sessions can be read and watched, each with its own reading side: the
   * bindings, or the registry they are kept in. Each installation is read in its own home.
   */
  readonly harnesses: readonly ReadingBinding[] | HarnessInstanceRegistry;
  readonly timing?: WatchTiming;
  readonly clock?: WatchClock;
  /** Optional explicit SQLite cache/FTS5 path (defaults to `<home>/history-index.db` or `:memory:`). */
  readonly indexPath?: string;
}

function bindingsOf(options: HistoryOptions): ReadingBinding[] {
  const { harnesses } = options;
  return harnesses instanceof HarnessInstanceRegistry ? harnesses.bindings() : [...harnesses];
}

const keyOf = (id: SessionId): string => `${id.harness}\u0000${id.native}`;

/** The names of the records of the sessions module this plugin reads: a session niwa started, and its end. */
const SESSION_STARTED = recordTypeName("session.started");
const SESSION_ENDED = recordTypeName("session.ended");
/** The record the insert inside a harness writes when the harness says a session ended. */
const INSERT_SESSION_ENDED = recordTypeName("insert.session-ended");

/** A session as the sessions module names it, `<harness> <native>`, as a reading side names it. */
function sessionOfRef(ref: unknown): SessionId | undefined {
  if (typeof ref !== "string") return undefined;
  const space = ref.indexOf(" ");
  if (space <= 0 || space === ref.length - 1) return undefined;
  return sessionId(harnessId(ref.slice(0, space)), ref.slice(space + 1));
}

/** The session a record of the insert names, `{ harness, native }`. */
function sessionOfPair(value: unknown): SessionId | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { harness, native } = value as { harness?: unknown; native?: unknown };
  return typeof harness === "string" && typeof native === "string" && harness !== "" && native !== "" ? sessionId(harnessId(harness), native) : undefined;
}

/** Does a process live? A process that exists but is not ours to signal lives too. */
function lives(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

export function history(options: HistoryOptions): Plugin {
  return plugin("history", (api: PluginApi) => {
    api.declare(...HISTORY_TYPES);
    api.db.migrate(HISTORY_MIGRATIONS);
    const store = new HistoryStore(api.db);
    const bindings = bindingsOf(options);
    let indexHandle: { readonly index: HistoryIndex; readonly release: () => Promise<void> } | undefined;
    const getIndex = (): HistoryIndex => {
      if (indexHandle !== undefined && indexHandle.index.open) return indexHandle.index;
      let dbPath = options.indexPath;
      if (dbPath === undefined) {
        try {
          const homeDir = typeof api.home === "function" ? api.home() : undefined;
          dbPath = typeof homeDir === "string" && homeDir.length > 0 ? join(homeDir, "history-index.db") : ":memory:";
        } catch {
          dbPath = ":memory:";
        }
      }
      indexHandle = acquireHistoryIndex(dbPath);
      return indexHandle.index;
    };
    const getAccelerators = (): readonly HistoryAcceleratorOffer[] =>
      typeof api.offers === "function" ? api.offers(HISTORY_ACCELERATOR).map((entry) => entry.value) : [];
    const historySurface = createHistorySurface({
      store,
      getIndex,
      getAccelerators,
      bindings,
    });
    if (typeof api.offer === "function") {
      api.offer(SURFACE_SOURCE, historySurface.source);
      for (const slice of historySurface.slices) api.offer(GLANCE_SLICE, slice);
      api.offer(UI_MODULE, historySurface.uiModule);
    }
    /** The watches that are on: the signal that stops one, and the task that settles when it has stopped writing. */
    const watches = new Map<string, { readonly controller: AbortController; finished: Promise<void> }>();
    const clock = options.clock ?? SYSTEM_CLOCK;
    const timing = options.timing ?? DEFAULT_WATCH_TIMING;

    const readingOf = (id: SessionId) => {
      const binding = bindings.find((candidate) => candidate.instance.id === id.harness);
      if (binding === undefined || binding.reading === undefined) {
        throw new Error(`harness "${id.harness}" has no reading side to watch a session with`);
      }
      requireAbility(binding.instance, "reading", "read");
      return binding.reading;
    };

    /** The starts of watches in progress, by session: a start is reserved before its first await. */
    const starting = new Map<string, Promise<void>>();

    /**
     * Start watching a session with `start`, unless it is watched or a start is already under way, in
     * which case the caller shares that start. The reservation is released when the start is done or fails.
     */
    const begin = async (id: SessionId, start: () => Promise<void>): Promise<void> => {
      const key = keyOf(id);
      const under = starting.get(key);
      if (under !== undefined) return await under;
      const running = watches.get(key);
      if (running !== undefined && !running.controller.signal.aborted) return;
      // A watch that is stopping finishes what it was writing before the next one starts.
      const task = running === undefined ? start() : running.finished.then(start);
      starting.set(key, task);
      try {
        await task;
      } finally {
        starting.delete(key);
      }
    };

    /** Stop following a session, when it is followed, and wait until the watch has stopped writing. */
    const stop = async (id: SessionId): Promise<void> => {
      const watch = watches.get(keyOf(id));
      if (watch === undefined) return;
      watch.controller.abort();
      await watch.finished;
    };

    /**
     * End the watch of a session with the record `write` makes. The watch is stopped first and what it
     * was writing lands before the end, never after it; when the watch itself wrote the end meanwhile,
     * nothing more is written. False when the session is not watched.
     */
    const finish = async (id: SessionId, write: () => Promise<unknown>): Promise<boolean> => {
      if (store.standingOf(id)?.watching !== true) return false;
      await stop(id);
      if (store.standingOf(id)?.watching !== true) return false;
      await write();
      return true;
    };

    /**
     * Write a record the watch learned. A write that fails while the host runs is tried again, so a
     * watch does not end with the journal still saying it is on; a stop ends the trying.
     */
    const publish = async (signal: AbortSignal, write: () => void | Promise<unknown>): Promise<boolean> => {
      while (!signal.aborted) {
        try {
          await write();
          return true;
        } catch {
          await clock.sleep(timing.pollMs, signal);
        }
      }
      return false;
    };

    /** Follow a session; what it learns is written atomically as row + record until it ends or stops. */
    const follow = (id: SessionId, standing: Partial<Omit<WatchStanding, "session" | "watching">>): void => {
      const key = keyOf(id);
      if (watches.has(key)) return;
      const reading = readingOf(id);
      const controller = new AbortController();
      const watch = { controller, finished: Promise.resolve() };
      watches.set(key, watch);
      const owned = store.isOwned(id);
      watch.finished = (async () => {
        try {
          const events = watchSession(reading, id, {
            signal: controller.signal,
            timing,
            clock,
            ...(standing.from === undefined ? {} : { from: standing.from }),
            ...(standing.progress === undefined ? {} : { progress: standing.progress }),
            ...(standing.paused ? { paused: true } : {}),
            // A session niwa runs ends when niwa says so: its quiet is a wait for the next turn.
            ...(owned ? { guessEnd: false } : {}),
            ...(standing.pid === undefined ? {} : { alive: () => lives(standing.pid!) }),
          });
          for await (const event of events) {
            let written: boolean;
            switch (event.kind) {
              case "progress":
                written = await publish(controller.signal, () => {
                  api.db.transaction((tx) => {
                    store.recordProgress(tx.client, id, event.done, event.total, event.at);
                    tx.emit(SessionProgress, { session: id, done: event.done, total: event.total, at: event.at });
                  });
                });
                break;
              case "paused":
                written = await publish(controller.signal, () => {
                  api.db.transaction((tx) => {
                    store.recordPaused(tx.client, id, event.upto);
                    tx.emit(HistorySessionPaused, { session: id, upto: event.upto, why: event.why });
                  });
                });
                break;
              case "ended":
                written = await publish(controller.signal, () => {
                  api.db.transaction((tx) => {
                    store.recordStopped(tx.client, id);
                    tx.emit(HistorySessionEnded, { session: id, certainty: event.certainty, why: event.why });
                  });
                });
                break;
            }
            if (!written) break;
          }
        } catch {
          // A watch that cannot go on is dropped; the store still says it is on, so the next start resumes it.
        } finally {
          if (watches.get(key) === watch) watches.delete(key);
        }
      })();
    };

    /** The certainty a signal of the end gives. */
    const certaintyOf = (signal: EndSignal) => (GUESSED_SIGNALS.includes(signal) ? "guessed" : "exact");

    api.action(
      action(historyWatch, {
        // A watch that is already on is left as it is: it may be asked for again.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const id = input.session;
          await begin(id, async () => {
            const reading = readingOf(id);
            let cwd: string | undefined;
            for await (const info of reading.list({ natives: [id.native] })) cwd = info.cwd ?? cwd;
            // A session watched before goes on from where that watch left it, saying no progress twice.
            const before = store.standingOf(id);
            ctx.db.transaction((tx) => {
              tx.emit(HistorySessionSeen, {
                session: id,
                harness: id.harness,
                ...(cwd === undefined ? {} : { cwd }),
                ...(input.pid === undefined ? {} : { pid: input.pid }),
              });
              store.recordSeen(tx.client, id, input.pid);
            });
            // Only where the earlier watch got to is carried over: the process is the one this call names, if any.
            follow(id, {
              ...(before?.from === undefined ? {} : { from: before.from }),
              ...(before?.progress === undefined ? {} : { progress: before.progress }),
              paused: before?.paused === true,
              ...(input.pid === undefined ? {} : { pid: input.pid }),
            });
          });
          return { watching: true };
        },
      }),
    );

    api.action(
      action(historyRead, {
        // A read changes nothing: it may be made again.
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => await readTranscript(bindings.find((candidate) => candidate.instance.id === input.session.harness), input.session, input),
      }),
    );

    api.action(
      action(historyReadRange, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => {
          const id = resolveRangeRef(input.ref);
          return await readTranscriptRange(
            bindings.find((candidate) => candidate.instance.id === id.harness),
            id,
            input,
          );
        },
      }),
    );

    api.action(
      action(historyList, {
        // A listing changes nothing: it may be made again.
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => await listSessions(bindings, input, getIndex()),
      }),
    );

    api.action(
      action(historySearch, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => {
          if (input.session !== undefined) {
            return await searchSession(
              bindings.find((candidate) => candidate.instance.id === input.session!.harness),
              input.session,
              input,
            );
          }
          return await searchSessions(bindings, input, {
            index: getIndex(),
            accelerators: getAccelerators(),
            actionName: "history.search",
          });
        },
      }),
    );

    api.action(
      action(historyUnwatch, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          // The store says whether a watch is on: one whose task has gone is still stopped by writing so.
          const stopped = await finish(input.session, async () => {
            ctx.db.transaction((tx) => {
              tx.emit(HistorySessionUnwatched, { session: input.session });
              store.recordStopped(tx.client, input.session);
            });
          });
          return { stopped };
        },
      }),
    );

    api.action(
      action(historySignal, {
        // An end already written is not written again: the signal may be given again.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          // A session niwa runs ends when niwa says so: a sign that only suggests an end does not end it.
          if (GUESSED_SIGNALS.includes(input.signal) && store.isOwned(input.session)) return { ended: false };
          const ended = await finish(input.session, async () => {
            ctx.db.transaction((tx) => {
              tx.emit(HistorySessionEnded, { session: input.session, certainty: certaintyOf(input.signal), why: input.signal });
              store.recordStopped(tx.client, input.session);
            });
          });
          return { ended };
        },
      }),
    );

    // Handler-guarded internal actions so subscriber transitions commit Drizzle rows and records together.
    const recordAutoSeenRef = actionRef("history.internal.session.seen", {
      description: "Records an automatically watched session atomically.",
      input: HistorySessionSeen.schema,
      output: z.object({}),
      internal: true,
    });
    const recordAutoEndedRef = actionRef("history.internal.session.ended", {
      description: "Records a watched session end atomically.",
      input: HistorySessionEnded.schema,
      output: z.object({}),
      internal: true,
    });
    api.action(
      action(recordAutoSeenRef, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (payload, ctx) => {
          if (ctx.caller.kind !== "handler" || !String(ctx.caller.handler).startsWith("history/")) {
            throw new Error("only history handlers perform internal watch transitions");
          }
          ctx.db.transaction((tx) => {
            tx.emit(HistorySessionSeen, payload);
            store.recordSeen(tx.client, payload.session, payload.pid);
          });
          return {};
        },
      }),
    );
    api.action(
      action(recordAutoEndedRef, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (payload, ctx) => {
          if (ctx.caller.kind !== "handler" || !String(ctx.caller.handler).startsWith("history/")) {
            throw new Error("only history handlers perform internal watch transitions");
          }
          ctx.db.transaction((tx) => {
            tx.emit(HistorySessionEnded, payload);
            store.recordStopped(tx.client, payload.session);
          });
          return {};
        },
      }),
    );

    // The sessions niwa starts, and the ends niwa and the inserts say: read by their names, from the
    // moment the plugin first serves, so the sessions of an older journal are not watched again.
    let firstServed: number | undefined;
    api.subscribers(() => {
      const journal = api.journal?.();
      if (journal === undefined) return [];
      firstServed ??= journal.last();
      // One subscription, so a session's start is always taken before its end.
      const sessions: Subscriber = {
        id: "niwa-sessions",
        queries: [{ types: [SESSION_STARTED, SESSION_ENDED, INSERT_SESSION_ENDED] }],
        from: firstServed,
        handler: async (data, ctx, stored) => {
          const { session, cwd } = data as { session?: unknown; cwd?: unknown };
          if (stored.type === SESSION_STARTED) {
            const id = sessionOfRef(session);
            if (id === undefined) return;
            store.recordOwned(api.db.client, id);
            // A session of an installation with no reading side has no transcript to follow.
            if (bindings.find((candidate) => candidate.instance.id === id.harness)?.reading === undefined) return;
            await begin(id, async () => {
              await ctx.call(recordAutoSeenRef, { session: id, harness: id.harness, ...(typeof cwd === "string" ? { cwd } : {}) });
              follow(id, {});
            });
            return;
          }
          const id = stored.type === SESSION_ENDED ? sessionOfRef(session) : sessionOfPair(session);
          if (id === undefined) return;
          const why: EndSignal = stored.type === SESSION_ENDED ? "session-ended" : "end-hook";
          await finish(id, () => ctx.call(recordAutoEndedRef, { session: id, certainty: certaintyOf(why), why }));
        },
      };
      return [sessions];
    });

    // The watches the store says are on go on from their last pause; all stop with the host.
    api.service(() => {
      for (const standing of store.activeWatches()) {
        try {
          follow(standing.session, standing);
        } catch {
          // An installation that is gone has nothing to watch with.
        }
      }
      return async () => {
        for (const { controller } of watches.values()) controller.abort();
        watches.clear();
        const handle = indexHandle;
        indexHandle = undefined;
        if (handle !== undefined) await handle.release();
      };
    });
  }, { version: "1", summary: "Unmanaged harness session transcripts, search, and watches" });
}
