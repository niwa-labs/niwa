import { PassThrough, Writable } from "node:stream";

import { expect, test } from "bun:test";

import { StderrTail, attachStdioAcp, isStdioWritable } from "../src/index.ts";
import type { AgentNotification, AgentRequest, StdioProcess } from "../src/index.ts";

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => written.push(chunk));
  const child: StdioProcess = { stdin, stdout, stderr };
  return { child, stdin, stdout, stderr, written };
}

test("attachStdioAcp routes UTF-8 stdout lines (including split multi-byte chars) and writes newline-delimited JSON", async () => {
  const { child, stdout, written } = fakeChild();
  const requests: AgentRequest[] = [];
  const notifications: AgentNotification[] = [];
  const unreadable: string[] = [];
  let stdoutEnded = 0;
  let resolveEnded!: () => void;
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });

  const wire = attachStdioAcp(child, {
    onRequest: (req) => requests.push(req),
    onNotification: (note) => notifications.push(note),
    onUnreadable: (line) => unreadable.push(line),
    onStdoutEnd: () => {
      stdoutEnded += 1;
      resolveEnded();
    },
  });

  const pending = wire.client.request("initialize", { protocolVersion: 1 });
  await wire.lastWrite;
  expect(written.join("")).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}\n');

  // Split a multi-byte UTF-8 character ("🚀") across two raw Buffer chunks on stdout.
  const frame = Buffer.from(
    '{"jsonrpc":"2.0","method":"session/update","params":{"text":"🚀"}}\n' +
      '{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{}}\n' +
      'not json\n' +
      '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n',
    "utf8",
  );
  const splitAt = frame.indexOf(0xf0) + 2; // right inside the 4-byte emoji
  stdout.write(frame.subarray(0, splitAt));
  stdout.write(frame.subarray(splitAt));
  stdout.end();

  expect(await pending).toEqual({ ok: true, result: { ok: true } });
  await ended;
  expect(notifications).toEqual([
    { jsonrpc: "2.0", method: "session/update", params: { text: "🚀" } },
  ]);
  expect(requests.map((r) => r.id)).toEqual(["p1"]);
  expect(unreadable).toEqual(["not json"]);
  expect(stdoutEnded).toBe(1);

  wire.detach();
});

test("attachStdioAcp reports unsent on closed, destroyed, missing, guarded, or detached stdin", async () => {
  const { child, stdin } = fakeChild();
  let writableGuard = true;
  const wire = attachStdioAcp(child, {
    onRequest: () => {},
    onNotification: () => {},
    canWrite: () => writableGuard,
  });

  expect(isStdioWritable(stdin)).toBe(true);
  writableGuard = false;
  expect(wire.client.notify("session/cancel", {})).toBe("unsent");
  expect(await wire.client.request("ping", {})).toEqual({
    ok: false,
    error: "the request was not written",
    dispatch: "unsent",
  });

  writableGuard = true;
  stdin.end();
  expect(isStdioWritable(stdin)).toBe(false);
  expect(wire.client.notify("session/cancel", {})).toBe("unsent");

  const destroyed = new PassThrough();
  destroyed.destroy();
  expect(isStdioWritable(destroyed)).toBe(false);
  expect(isStdioWritable(null)).toBe(false);
  expect(isStdioWritable(undefined)).toBe(false);

  const missingStdin = attachStdioAcp({}, { onRequest: () => {}, onNotification: () => {} });
  expect(missingStdin.client.notify("ping", {})).toBe("unsent");

  const active = fakeChild();
  const activeWire = attachStdioAcp(active.child, { onRequest: () => {}, onNotification: () => {} });
  activeWire.detach();
  expect(activeWire.client.notify("ping", {})).toBe("unsent");
});

test("attachStdioAcp tracks stdin backpressure and resolves drain() when flushed", async () => {
  let releaseChunk!: () => void;
  const writtenChunks: string[] = [];
  const slowStdin = new Writable({
    highWaterMark: 8,
    write(chunk: Buffer, _encoding, callback) {
      writtenChunks.push(chunk.toString("utf8"));
      releaseChunk = () => callback();
    },
  });
  const wire = attachStdioAcp(
    { stdin: slowStdin },
    { onRequest: () => {}, onNotification: () => {} },
  );

  expect(wire.backpressured).toBe(false);
  await wire.drain(); // resolves immediately when not backpressured

  const outcome = wire.client.notify("session/prompt", { text: "payload larger than highWaterMark" });
  expect(outcome).toBe("accepted");
  expect(wire.backpressured).toBe(true);

  let drained = false;
  const waiting = wire.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);

  releaseChunk();
  await waiting;
  await wire.lastWrite;
  expect(drained).toBe(true);
  expect(wire.backpressured).toBe(false);
  expect(writtenChunks).toHaveLength(1);
  wire.detach();
});

test("attachStdioAcp surfaces async write errors without unhandledRejection and handles sync throw", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const errors: Error[] = [];
    const failingStdin = new Writable({
      write(_chunk, _encoding, callback) {
        queueMicrotask(() => callback(Object.assign(new Error("broken pipe"), { code: "EPIPE" })));
      },
    });
    const wire = attachStdioAcp(
      { stdin: failingStdin },
      {
        onRequest: () => {},
        onNotification: () => {},
        onWriteError: (err) => errors.push(err),
      },
    );

    expect(wire.client.notify("session/cancel", {})).toBe("accepted");
    await expect(wire.lastWrite).rejects.toThrow("broken pipe");
    expect(errors.map((e) => e.message)).toEqual(["broken pipe"]);

    // Synchronous throw settles request immediately as uncertain and notify as unknown.
    const syncErrors: Error[] = [];
    const syncStdin = new PassThrough();
    syncStdin.write = () => {
      throw new Error("sync write failure");
    };
    const syncWire = attachStdioAcp(
      { stdin: syncStdin },
      {
        onRequest: () => {},
        onNotification: () => {},
        onWriteError: (err) => syncErrors.push(err),
      },
    );
    expect(await syncWire.client.request("ping", {})).toEqual({
      ok: false,
      error: "sync write failure",
      dispatch: "uncertain",
    });
    expect(syncWire.client.notify("ping", {})).toBe("unknown");
    expect(syncErrors).toHaveLength(2);

    await Bun.sleep(10);
    expect(unhandled).toEqual([]);
    wire.detach();
    syncWire.detach();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("attachStdioAcp captures bounded stderr tail and forwards chunks to onStderr", () => {
  const { child, stderr } = fakeChild();
  const seen: string[] = [];
  const external = new StderrTail(8);
  const wire = attachStdioAcp(child, {
    onRequest: () => {},
    onNotification: () => {},
    stderr: external,
    onStderr: (chunk) => seen.push(chunk),
  });

  stderr.write("12345");
  stderr.write("67890");
  expect(seen).toEqual(["12345", "67890"]);
  expect(wire.stderr).toBe(external);
  expect(wire.stderr.text()).toBe("34567890");
  wire.detach();
});

test("attachStdioAcp handles overflow by closing client by default or invoking custom onOverflow", async () => {
  const first = fakeChild();
  const defaultWire = attachStdioAcp(first.child, {
    onRequest: () => {},
    onNotification: () => {},
    maxLineBytes: 32,
  });
  const call = defaultWire.client.request("ping", {});
  first.stdout.write("x".repeat(64));
  expect(await call).toMatchObject({
    ok: false,
    dispatch: "uncertain",
    error: "a line of the agent's output was longer than the frame budget",
  });
  expect(first.stdout.listenerCount("data")).toBe(0);

  const second = fakeChild();
  let customCalls = 0;
  const customWire = attachStdioAcp(second.child, {
    onRequest: () => {},
    onNotification: () => {},
    maxLineBytes: 32,
    onOverflow: () => {
      customCalls += 1;
      customWire.close("custom overflow");
    },
  });
  const call2 = customWire.client.request("ping", {});
  second.stdout.write("y".repeat(64));
  expect(customCalls).toBe(1);
  expect(await call2).toMatchObject({ ok: false, error: "custom overflow" });
});

test("detach removes all stream listeners and close fails pending calls cleanly", async () => {
  const { child, stdin, stdout, stderr } = fakeChild();
  const notes: AgentNotification[] = [];
  const wire = attachStdioAcp(child, {
    onRequest: () => {},
    onNotification: (n) => notes.push(n),
  });

  expect(stdout.listenerCount("data")).toBe(1);
  expect(stdout.listenerCount("end")).toBe(1);
  expect(stderr.listenerCount("data")).toBe(1);
  expect(stdin.listenerCount("error")).toBe(1);
  expect(stdin.listenerCount("drain")).toBe(1);
  expect(stdin.listenerCount("close")).toBe(1);

  const inflight = wire.client.request("session/prompt", {});
  wire.close("session stopped");
  // Idempotent second call.
  wire.detach();

  expect(await inflight).toEqual({
    ok: false,
    error: "session stopped",
    dispatch: "uncertain",
  });
  expect(stdout.listenerCount("data")).toBe(0);
  expect(stdout.listenerCount("end")).toBe(0);
  expect(stderr.listenerCount("data")).toBe(0);
  expect(stdin.listenerCount("drain")).toBe(0);
  // Passive error absorber stays attached until stdin closes so late async EPIPE never crashes the host.
  expect(stdin.listenerCount("error")).toBe(1);
  expect(stdin.listenerCount("close")).toBe(1);

  stdin.destroy();
  await Bun.sleep(10);
  expect(stdin.listenerCount("error")).toBe(0);
  expect(stdin.listenerCount("close")).toBe(0);

  // Subsequent chunks are ignored after detach.
  stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{}}\n');
  stderr.write("late stderr");
  expect(notes).toEqual([]);
  expect(wire.stderr.text()).toBe("");
});

test("detach absorbs late async EPIPE on stdin without crashing and cleans up on close", async () => {
  let failWrite!: (err: Error) => void;
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      failWrite = (err) => callback(err);
    },
  });
  const errors: Error[] = [];
  const wire = attachStdioAcp(
    { stdin },
    {
      onRequest: () => {},
      onNotification: () => {},
      onWriteError: (err) => errors.push(err),
    },
  );

  expect(wire.client.notify("session/cancel", {})).toBe("accepted");
  // Detach/close while the write is still in-flight.
  wire.close("shutting down");
  expect(stdin.listenerCount("error")).toBe(1);

  // Trigger async EPIPE after detach — must be absorbed, not thrown as an uncaught error event.
  failWrite(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  await Bun.sleep(10);
  expect(errors.map((e) => e.message)).toEqual(["write EPIPE"]);

  stdin.destroy();
  await Bun.sleep(10);
  expect(stdin.listenerCount("error")).toBe(0);
  expect(stdin.listenerCount("close")).toBe(0);

  // Detaching when stdin is already closed removes all listeners immediately.
  const closedStdin = new PassThrough();
  closedStdin.destroy();
  await Bun.sleep(10);
  const closedWire = attachStdioAcp({ stdin: closedStdin }, { onRequest: () => {}, onNotification: () => {} });
  closedWire.detach();
  expect(closedStdin.listenerCount("error")).toBe(0);
  expect(closedStdin.listenerCount("close")).toBe(0);
});
