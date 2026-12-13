// Unit tests for the browser bridge (`packages/web/src/bridge.ts`):
//   - Single multiplexed SSE stream across records.on, state.on, sessions.on, and auto-reload
//   - Exponential-backoff reconnect with Last-Event-ID and seq deduplication
//   - call() & NiwaCallError, records.read(), matchRecordQuery()
//   - state.{get,set,delete,list,on}, files.{list,upload,url,delete}
//   - start() & run() workflow wait loop (running -> done / superseded / failed / cancelled / paused)
//   - sessions.{start,send,read,on,stream}, requests.{open,answer}, viewer()
//   - ui.{theme,onTheme,navigate,openApp,openSession,openRun} & postMessage sync
//   - Automatic error reporting (dedup, rate limit, swallow app.report failure)
//   - Automatic reload on app.published and app.activated

import { expect, test } from "bun:test";

import {
  createNiwaBridge,
  matchRecordQuery,
  NiwaCallError,
  safeSubpathForReload,
  type BridgeDocumentElementLike,
  type BridgeLocationLike,
  type BridgeRecord,
  type BridgeWindowLike,
} from "../src/bridge.ts";

const VER_1 = "1".repeat(64);
const VER_2 = "2".repeat(64);

function makeRecord(seq: number, type: string, data: unknown, stream = "main"): BridgeRecord {
  return {
    id: `rec-${seq}`,
    seq,
    stream,
    type,
    schema: 1,
    root: `rec-${seq}`,
    cause: null,
    at: 1_700_000_000_000 + seq,
    actor: { kind: "host" },
    data,
  };
}

function createControllableSse() {
  const encoder = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
    cancel() {
      closed = true;
    },
  });
  return {
    stream,
    pushRaw(text: string) {
      if (!closed) ctrl.enqueue(encoder.encode(text));
    },
    pushRecord(record: BridgeRecord) {
      this.pushRaw(`id: ${record.seq}\ndata: ${JSON.stringify(record)}\n\n`);
    },
    pushEvent(event: string, data: unknown, id?: string) {
      const idLine = id !== undefined ? `id: ${id}\n` : "";
      this.pushRaw(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (!closed) {
        closed = true;
        ctrl.close();
      }
    },
  };
}

function createFakeDom(initialParentDark = false) {
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const docEl: BridgeDocumentElementLike = {
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    classList: {
      contains: (token) => classes.has(token),
      toggle: (token, force) => {
        const next = force ?? !classes.has(token);
        if (next) classes.add(token);
        else classes.delete(token);
        return next;
      },
    },
  };

  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const postedToParent: Array<{ message: unknown; targetOrigin: string }> = [];
  const dispatched: Event[] = [];
  const parentClasses = new Set<string>(initialParentDark ? ["dark"] : []);

  const win: BridgeWindowLike = {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event) {
      dispatched.push(event);
      return true;
    },
    parent: {
      postMessage(message, targetOrigin) {
        postedToParent.push({ message, targetOrigin });
      },
      document: {
        documentElement: {
          setAttribute() {},
          getAttribute: () => null,
          classList: {
            contains: (token) => parentClasses.has(token),
            toggle: () => false,
          },
        },
      },
    },
  };

  const assigned: string[] = [];
  const replaced: string[] = [];
  const location: BridgeLocationLike = {
    pathname: `/a/demo/${VER_1}/sub/view.html`,
    search: "?tab=1",
    hash: "#top",
    origin: "http://niwa-test.localhost:1234",
    assign(url) {
      assigned.push(url);
    },
    replace(url) {
      replaced.push(url);
    },
  };

  const emitWindow = (type: string, event: unknown) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };

  return { attrs, classes, docEl, win, location, postedToParent, dispatched, assigned, replaced, emitWindow };
}

async function flush(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("matchRecordQuery matches types, wildcards, streams, dotted filters, and where predicates", () => {
  const rec = makeRecord(1, "workflow.run.started", { run: "run-1", meta: { env: "prod", count: 3 } }, "wf");
  expect(matchRecordQuery({}, rec)).toBe(true);
  expect(matchRecordQuery({ types: ["workflow.run.started"] }, rec)).toBe(true);
  expect(matchRecordQuery({ types: ["workflow.*"] }, rec)).toBe(true);
  expect(matchRecordQuery({ types: ["workflowx.*"] }, rec)).toBe(false);
  expect(matchRecordQuery({ stream: "wf" }, rec)).toBe(true);
  expect(matchRecordQuery({ stream: "other" }, rec)).toBe(false);
  expect(matchRecordQuery({ filter: { run: "run-1", "meta.env": "prod" } }, rec)).toBe(true);
  expect(matchRecordQuery({ filter: { "meta.count": 4 } }, rec)).toBe(false);
  expect(matchRecordQuery({ where: (r) => r.seq === 1 }, rec)).toBe(true);
  expect(matchRecordQuery({ where: (r) => r.seq === 2 }, rec)).toBe(false);

  expect(safeSubpathForReload(`/a/demo/${VER_1}/nested/page.html`, "demo", VER_1)).toBe("nested/page.html");
  expect(safeSubpathForReload(`/a/demo/${VER_1}/`, "demo", VER_1)).toBe("");
});

test("single multiplexed SSE stream serves records.on, state.on, sessions.on, auto-reload and reconnects with Last-Event-ID", async () => {
  const sseCalls: Array<{ url: string; lastEventId: string | null }> = [];
  const callInputs: Array<{ action: string; input: unknown }> = [];
  const streams: Array<ReturnType<typeof createControllableSse>> = [];
  const dom = createFakeDom(true);

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "/api/info") {
      return new Response(JSON.stringify({ actions: [], seq: 10 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("/api/events")) {
      const headers = new Headers(init?.headers);
      sseCalls.push({ url, lastEventId: headers.get("last-event-id") });
      const sse = createControllableSse();
      streams.push(sse);
      return new Response(sse.stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    }
    if (url === "/api/call") {
      const body = JSON.parse(String(init?.body)) as { action: string; input: unknown };
      callInputs.push(body);
      if (body.action === "kv.get") {
        return new Response(JSON.stringify({ entry: { value: { count: 42 }, version: 3, updatedAt: 100 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (body.action === "session.get") {
        return new Response(JSON.stringify({ id: "s-1", ref: "codex native-9" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "demo", version: VER_1, title: "Demo", workflows: {} },
    fetch: mockFetch,
    location: dom.location,
    window: dom.win,
    documentElement: dom.docEl,
    retryDelay: () => 5,
  });

  const gotRecords: BridgeRecord[] = [];
  const gotState: Array<{ key: string; value?: unknown; version?: number; deleted?: boolean }> = [];
  const gotSessions: unknown[] = [];

  const off1 = niwa.records.on({ types: ["commitment.*"] }, (r) => gotRecords.push(r));
  const off2 = niwa.state.on((change) => gotState.push(change));
  const off3 = niwa.sessions.on("s-1", (ev) => gotSessions.push(ev));

  await flush();
  // Despite 3 user subscriptions + auto-reload, ONLY ONE SSE stream was opened, starting at seq=10!
  expect(sseCalls).toHaveLength(1);
  expect(sseCalls[0]!.url).toBe("/api/events?after=10");
  expect(sseCalls[0]!.lastEventId).toBeNull();

  // Push records across all subscribed families.
  streams[0]!.pushRecord(makeRecord(11, "commitment.created", { id: "com-1" }));
  streams[0]!.pushRecord(makeRecord(12, "kv.changed", { namespace: "app:demo", key: "settings", version: 3 }));
  streams[0]!.pushRecord(makeRecord(13, "kv.changed", { namespace: "app:other", key: "ignored", version: 1 }));
  streams[0]!.pushRecord(makeRecord(14, "kv.changed", { namespace: "app:demo", key: "old", version: 2, deleted: true }));
  streams[0]!.pushRecord(makeRecord(15, "session.turn-started", { session: "codex native-9", turn: 1 }));
  await flush();

  expect(gotRecords.map((r) => r.seq)).toEqual([11]);
  expect(gotState).toEqual([
    { key: "settings", value: { count: 42 }, version: 3 },
    { key: "old", deleted: true, version: 2 },
  ]);
  expect(gotSessions).toHaveLength(1);
  expect((gotSessions[0] as BridgeRecord).type).toBe("session.turn-started");

  // Simulate SSE drop -> reconnects with after=15 and Last-Event-ID: 15, deduplicates seq <= 15!
  streams[0]!.close();
  await flush(40);
  expect(sseCalls).toHaveLength(2);
  expect(sseCalls[1]!.url).toBe("/api/events?after=15");
  expect(sseCalls[1]!.lastEventId).toBe("15");

  // Duplicate seq 15 is ignored; seq 16 triggers auto-reload on app.published!
  streams[1]!.pushRecord(makeRecord(15, "commitment.created", { id: "dup" }));
  streams[1]!.pushRecord(makeRecord(16, "app.published", { id: "demo", version: VER_2 }));
  await flush();

  expect(gotRecords.map((r) => r.seq)).toEqual([11]);
  expect(dom.replaced).toEqual([`/a/demo/${VER_2}/sub/view.html?tab=1#top`]);
  expect(dom.postedToParent).toContainEqual({
    message: { type: "niwa:version", appId: "demo", version: VER_2 },
    targetOrigin: dom.location.origin,
  });

  off1();
  off2();
  off3();
  destroy();
});

test("call(), state CRUD, files CRUD, requests, viewer, and NiwaCallError", async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ url, method, body });

    if (url === "/api/call") {
      const { action, input: arg } = body as { action: string; input: Record<string, unknown> };
      if (action === "forbidden.action") return new Response("grant denied", { status: 403 });
      if (action === "kv.get") {
        return new Response(JSON.stringify({ entry: arg.key === "missing" ? null : { value: [1, 2], version: 2 } }));
      }
      if (action === "kv.set") return new Response(JSON.stringify({ key: arg.key, version: 3, updatedAt: 1 }));
      if (action === "kv.delete") return new Response(JSON.stringify({ deleted: true, previousVersion: 3 }));
      if (action === "kv.list") {
        if (!arg.cursor) {
          return new Response(
            JSON.stringify({
              namespace: arg.namespace,
              entries: [{ key: "a", value: 1, version: 1 }],
              total: 2,
              hasMore: true,
              nextCursor: "c1",
            }),
          );
        }
        return new Response(
          JSON.stringify({
            namespace: arg.namespace,
            entries: [{ key: "b", value: 2, version: 1 }],
            total: 2,
          }),
        );
      }
      if (action === "request.open") return new Response(JSON.stringify({ requests: [{ id: "req-1", title: "Approve?" }] }));
      if (action === "request.answer") return new Response(JSON.stringify({ id: "req-1", accepted: true }));
    }
    if (url === "/api/viewer") {
      return new Response(JSON.stringify({ id: "owner", owner: true, actions: ["kv.get", "app.publish"] }));
    }
    if (url === "/api/apps/notes/files" && method === "GET") {
      return new Response(JSON.stringify({ files: [{ name: "a.txt", size: 3, contentType: "text/plain", updatedAt: 1, url: "/api/apps/notes/files/a.txt" }] }));
    }
    if (url.startsWith("/api/apps/notes/files?name=") && method === "POST") {
      return new Response(JSON.stringify({ name: "pic.png", size: 4, contentType: "image/png", updatedAt: 2, url: "/api/apps/notes/files/pic.png" }));
    }
    if (url === "/api/apps/notes/files/pic.png" && method === "DELETE") {
      return new Response(JSON.stringify({ deleted: true }));
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "notes", version: VER_1, title: "Notes", workflows: {} },
    fetch: mockFetch,
    autoReload: false,
    reportErrors: false,
  });

  // Error surface.
  await expect(niwa.call("forbidden.action")).rejects.toMatchObject({
    name: "NiwaCallError",
    status: 403,
    action: "forbidden.action",
    message: "grant denied",
  });

  // State CRUD under app:notes.
  expect(await niwa.state.get("items")).toEqual([1, 2]);
  expect(await niwa.state.get("missing")).toBeUndefined();
  expect(await niwa.state.set("items", [1, 2, 3], { expectedVersion: 2 })).toEqual({ version: 3 });
  await niwa.state.delete("items");
  expect(await niwa.state.list("a")).toEqual([
    { key: "a", value: 1, version: 1 },
    { key: "b", value: 2, version: 1 },
  ]);
  const getCall = calls.find((c) => (c.body as { action?: string } | undefined)?.action === "kv.get");
  expect(getCall?.body).toEqual({
    action: "kv.get",
    input: { namespace: "app:notes", key: "items", detail: "full" },
  });

  // Files wrapper.
  expect(await niwa.files.list()).toHaveLength(1);
  expect(niwa.files.url("pic.png")).toBe("/api/apps/notes/files/pic.png");
  const uploaded = await niwa.files.upload(new Blob(["1234"]), "pic.png");
  expect(uploaded.name).toBe("pic.png");
  expect(await niwa.files.delete("pic.png")).toEqual({ deleted: true });

  // Requests & viewer.
  expect(await niwa.requests.open()).toEqual([{ id: "req-1", title: "Approve?" }]);
  expect(await niwa.requests.answer("req-1", { ids: ["yes"] })).toEqual({ id: "req-1", accepted: true });
  const viewer = await niwa.viewer();
  expect(viewer.id).toBe("owner");
  expect(viewer.owner).toBe(true);
  expect(viewer.can("app.publish")).toBe(true);
  expect(viewer.can("nope")).toBe(false);

  destroy();
});

test("run() polls short workflow.wait calls until done, handles superseded, and throws on failed/cancelled/paused", async () => {
  const waits: Array<{ run: string; timeoutMs: number }> = [];
  let waitCount = 0;

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { action: string; input: Record<string, unknown> };
    if (body.action === "workflow.start") {
      return new Response(JSON.stringify({ run: `run-for-${String(body.input.id)}`, finished: false }));
    }
    if (body.action === "workflow.wait") {
      waits.push({ run: String(body.input.run), timeoutMs: Number(body.input.timeoutMs) });
      waitCount += 1;
      if (body.input.run === "run-for-wf-ok") {
        if (waitCount === 1) return new Response(JSON.stringify({ run: body.input.run, state: "running" }));
        if (waitCount === 2) {
          return new Response(JSON.stringify({ run: body.input.run, state: "finished", outcome: { status: "superseded", by: "run-v2" } }));
        }
      }
      if (body.input.run === "run-v2") {
        return new Response(JSON.stringify({ run: "run-v2", state: "finished", outcome: { status: "done", result: { verdict: "approve" } } }));
      }
      if (body.input.run === "run-for-wf-fail") {
        return new Response(
          JSON.stringify({ run: body.input.run, state: "finished", outcome: { status: "failed", error: { message: "bad output" } } }),
        );
      }
      if (body.input.run === "run-for-wf-cancel") {
        return new Response(JSON.stringify({ run: body.input.run, state: "finished", outcome: { status: "cancelled" } }));
      }
      if (body.input.run === "run-for-wf-pause") {
        return new Response(JSON.stringify({ run: body.input.run, state: "paused", reason: "step failed" }));
      }
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "pr", version: VER_1, title: "PR", workflows: { review: "wf-ok" } },
    fetch: mockFetch,
    waitTimeoutMs: 15_000,
    autoReload: false,
    reportErrors: false,
  });

  // Named workflow loops through running -> superseded -> done.
  const verdict = await niwa.run<{ verdict: string }>("review", { number: 7 });
  expect(verdict).toEqual({ verdict: "approve" });
  expect(waits).toEqual([
    { run: "run-for-wf-ok", timeoutMs: 15_000 },
    { run: "run-for-wf-ok", timeoutMs: 15_000 },
    { run: "run-v2", timeoutMs: 15_000 },
  ]);

  // Direct `wf-...` IDs also work; failure/cancellation/pause throw NiwaCallError.
  await expect(niwa.run("wf-fail")).rejects.toThrow("bad output");
  await expect(niwa.run("wf-cancel")).rejects.toThrow("cancelled");
  await expect(niwa.run("wf-pause")).rejects.toThrow("step failed");
  await expect(niwa.start("nonexistent")).rejects.toBeInstanceOf(NiwaCallError);

  destroy();
});

test("ui theme sync via postMessage & data-theme, navigation sync, and automatic error reporting dedup/rate-limit", async () => {
  const dom = createFakeDom(true);
  const reports: Array<Record<string, unknown>> = [];
  let clock = 1_000;
  let failReport = false;

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { action: string; input: Record<string, unknown> };
    if (body.action === "app.report") {
      if (failReport) return new Response("unavailable", { status: 503 });
      reports.push(body.input);
      return new Response(JSON.stringify({ ok: true }));
    }
    return new Response(JSON.stringify({}));
  }) as unknown as typeof fetch;

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "desk", version: VER_1, title: "Desk", workflows: {} },
    fetch: mockFetch,
    location: dom.location,
    window: dom.win,
    documentElement: dom.docEl,
    now: () => clock,
    autoReload: false,
    reportErrors: true,
  });

  // Initial theme inherited from parent Cockpit `.dark`.
  expect(niwa.ui.theme).toBe("dark");
  expect(dom.attrs.get("data-theme")).toBe("dark");
  expect(dom.classes.has("dark")).toBe(true);
  expect(dom.postedToParent[0]).toEqual({
    message: { type: "niwa:ready", app: { id: "desk", version: VER_1 } },
    targetOrigin: dom.location.origin,
  });

  // Theme update from parent Cockpit via postMessage updates DOM and notifies listeners.
  const themes: string[] = [];
  const offTheme = niwa.ui.onTheme((t) => themes.push(t));
  dom.emitWindow("message", { origin: dom.location.origin, data: { type: "niwa:theme", theme: "light" } });
  expect(niwa.ui.theme).toBe("light");
  expect(dom.attrs.get("data-theme")).toBe("light");
  expect(dom.classes.has("dark")).toBe(false);
  expect(themes).toEqual(["light"]);
  offTheme();

  // Cross-origin postMessage is ignored.
  dom.emitWindow("message", { origin: "https://evil.example", data: { type: "niwa:theme", theme: "dark" } });
  expect(niwa.ui.theme).toBe("light");

  // Navigation & cross-entity open sync with parent Cockpit frame.
  niwa.ui.navigate("items/42");
  niwa.ui.openApp("other", "/settings");
  niwa.ui.openSession("s-99");
  niwa.ui.openRun("run-77");
  expect(dom.postedToParent.map((p) => p.message)).toContainEqual({ type: "niwa:path", appId: "desk", path: "/items/42" });
  expect(dom.postedToParent.map((p) => p.message)).toContainEqual({
    type: "niwa:open",
    target: "app",
    id: "other",
    path: "/settings",
    href: "/apps/other?path=%2Fsettings",
  });
  expect(dom.postedToParent.map((p) => p.message)).toContainEqual({
    type: "niwa:open",
    target: "session",
    id: "s-99",
    href: "/sessions/s-99",
  });
  expect(dom.postedToParent.map((p) => p.message)).toContainEqual({
    type: "niwa:open",
    target: "run",
    id: "run-77",
    href: "/runs/run-77",
  });

  // Error reporting: sends `app.report`, deduplicates identical messages within 10s.
  dom.emitWindow("error", { message: "Boom!", error: new Error("Boom!") });
  dom.emitWindow("error", { message: "Boom!", error: new Error("Boom!") });
  dom.emitWindow("unhandledrejection", { reason: new Error("Rejected!") });
  await flush();
  expect(reports).toHaveLength(2);
  expect(reports[0]).toMatchObject({ id: "desk", version: VER_1, kind: "error", message: "Boom!" });
  expect(reports[1]).toMatchObject({ id: "desk", version: VER_1, kind: "unhandledrejection", message: "Rejected!" });

  // Rate limit caps at 10 reports per 60s window.
  for (let i = 0; i < 15; i += 1) {
    dom.emitWindow("error", { message: `unique-${i}` });
  }
  await flush();
  expect(reports).toHaveLength(10);

  // Advance clock past window, force `app.report` failure -> silently swallowed with no throw/loop.
  clock += 65_000;
  failReport = true;
  dom.emitWindow("error", { message: "after-window" });
  await flush();
  expect(reports).toHaveLength(10);

  destroy();
});

test("sessions.stream receives live frames & records, and app.activated reloads only on new version for same app", async () => {
  const sessionSse = createControllableSse();
  const eventsSse = createControllableSse();
  const dom = createFakeDom(false);

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "demo", version: VER_1, title: "Demo", workflows: {} },
    location: dom.location,
    window: dom.win,
    documentElement: dom.docEl,
    retryDelay: () => 5,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/info") return new Response(JSON.stringify({ actions: [], seq: 0 }));
      if (url.startsWith("/api/events")) {
        return new Response(eventsSse.stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }
      if (url.startsWith("/api/sessions/s-42/stream")) {
        return new Response(sessionSse.stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const streamEvents: unknown[] = [];
  const offStream = niwa.sessions.stream("s-42", (evt) => streamEvents.push(evt));
  await flush();

  sessionSse.pushEvent("frame", { channel: "session:s-42", data: { text: "hello" } });
  sessionSse.pushEvent("record", makeRecord(1, "session.turn-ended", { session: "codex n-1", turn: 1 }), "1");

  // Same version and other app should NOT reload; new version for `demo` via `app.activated` SHOULD reload.
  eventsSse.pushRecord(makeRecord(1, "app.activated", { id: "demo", version: VER_1 }));
  eventsSse.pushRecord(makeRecord(2, "app.activated", { id: "other", version: VER_2 }));
  await flush();
  expect(dom.replaced).toEqual([]);

  eventsSse.pushRecord(makeRecord(3, "app.activated", { id: "demo", version: VER_2 }));
  await flush();

  expect(streamEvents).toHaveLength(2);
  expect(streamEvents[0]).toEqual({ kind: "frame", channel: "session:s-42", data: { text: "hello" } });
  expect((streamEvents[1] as { kind: string; record: BridgeRecord }).kind).toBe("record");
  expect(dom.replaced).toEqual([`/a/demo/${VER_2}/sub/view.html?tab=1#top`]);

  offStream();
  destroy();
});

test("standalone UI navigation updates history query param and assigns URLs directly", () => {
  const replacedStates: Array<string | URL | null | undefined> = [];
  const assigned: string[] = [];
  const { niwa, destroy } = createNiwaBridge({
    app: { id: "solo", version: VER_1, title: "Solo", workflows: {} },
    autoReload: false,
    reportErrors: false,
    location: {
      pathname: `/a/solo/${VER_1}/`,
      search: "",
      hash: "",
      origin: "http://niwa-solo.localhost:9999",
      assign: (url) => assigned.push(url),
      replace: () => {},
    },
    history: {
      replaceState: (_data, _unused, url) => replacedStates.push(url),
    },
  });

  niwa.ui.navigate("/board/active");
  niwa.ui.openApp("other", "/details");
  niwa.ui.openSession("s-7");
  niwa.ui.openRun("run-9");

  expect(replacedStates).toEqual([`/a/solo/${VER_1}/?path=%2Fboard%2Factive`]);
  expect(assigned).toEqual(["/a/other/details", "/sessions/s-7", "/runs/run-9"]);

  destroy();
});

test("call() decodes structured Fault JSON payloads onto NiwaCallError", async () => {
  const details = { code: "REVISION", retryable: true, currentRev: 5, message: "session state changed" };
  const mockFetch = (async () =>
    new Response(JSON.stringify({ error: details.message, details }), {
      status: 409,
      headers: { "content-type": "application/json; charset=utf-8" },
    })) as unknown as typeof fetch;

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "notes", version: VER_1, title: "Notes", workflows: {} },
    fetch: mockFetch,
    autoReload: false,
    reportErrors: false,
  });

  await expect(niwa.call("session.message.send", {})).rejects.toMatchObject({
    name: "NiwaCallError",
    status: 409,
    action: "session.message.send",
    message: "session state changed",
    code: "REVISION",
    details,
  });

  destroy();
});
