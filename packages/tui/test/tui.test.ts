import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import {
  displayWidth,
  encodeProgressHuman,
  target,
  type GlanceDoc,
  type Item,
  type ProgressSummary,
} from "@niwa-labs/surface";
import type { LiteClient } from "@niwa-labs/client/lite";
import { runTui } from "../src/index.ts";
import { Keys } from "../src/keys.ts";
import { terminal } from "../src/terminal.ts";
import { Store, parseArgs } from "../src/state.ts";
import { render, plain, progressLines } from "../src/render.ts";
import { execute, prepare, preview } from "../src/actions.ts";
import { Connection } from "../src/rpc.ts";
const first: Item = {
  id: "one",
  title: "危険\x1b[31m\u202e task",
  short: "期限",
  severity: "urgent",
  origin: "agent",
  commands: ["request.answer"],
  measures: [{ kind: "count", value: 2 }],
  open: target.entity("request", "r"),
  subject: { kind: "request", id: "r" },
};
const doc: GlanceDoc = {
  asOf: 1,
  audience: "owner",
  view: "inbox",
  scope: { kind: "global" },
  sections: [{ id: "queue", status: "fresh", total: 1, items: [first] }],
};
function store() {
  const s = new Store(parseArgs(["--no-color"]));
  s.accept(doc);
  return s;
}
test("flags and mutually exclusive scopes", () => {
  expect(parseArgs(["missions", "--session", "s", "--compact"]).scope).toEqual({ session: "s" });
  expect(parseArgs(["--global"]).scope).toEqual({ global: true });
  expect(() => parseArgs(["--here", "--global"])).toThrow();
  expect(() => parseArgs(["--cwd"])).toThrow();
});
test("untrusted content is plain, narrow rendering respects display columns", () => {
  expect(plain(doc)).not.toMatch(/[\x1b\u202e]/);
  for (const width of [22, 44, 91, 92, 140]) {
    const frame = render(store(), width, 13);
    expect(frame).not.toContain("\x1b");
    for (const line of frame.split("\r\n")) expect(displayWidth(line)).toBeLessThan(width);
    expect(frame).toContain("╭─");
  }
});
test("split escape sequences, UTF-8 and reverse tab", async () => {
  const keys: string[] = [];
  const parser = new Keys((k) => keys.push(k));
  parser.feed("\x1b[");
  parser.feed("Bж\x1b[Z\x1b");
  await Bun.sleep(65);
  expect(keys).toEqual(["down", "ж", "previous", "escape"]);
});
for (const event of [
  "q",
  "interrupt",
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
  "output-error",
  "exit",
  "end",
  "error",
  "uncaughtExceptionMonitor",
]) {
  test("restores TTY exactly once on " + event, () => {
    const raw: boolean[] = [];
    let output = "";
    const input = Object.assign(new EventEmitter(), {
      isPaused: () => true,
      pause() {},
      resume() {},
      setRawMode(v: boolean) {
        raw.push(v);
      },
    });
    const out = Object.assign(new EventEmitter(), {
      write(v: string) {
        output += v;
      },
    });
    const signals = new EventEmitter();
    const tty = terminal(input as never, out as never, signals as never)(
      (k) => {
        if (k === "q") tty.finish(0);
      },
      () => {},
      () => {},
    );
    if (event === "q" || event === "interrupt") input.emit("data", event === "q" ? "q" : "\x03");
    else if (event === "end" || event === "error") input.emit(event);
    else if (event === "output-error") out.emit("error");
    else signals.emit(event);
    expect(raw).toEqual([true, false]);
    expect(output).toContain("\x1b[?1000h\x1b[?1006h");
    const reset = "\x1b[?1006l\x1b[?1000l\x1b[?2026l\x1b[0m\x1b[?25h\x1b[?1049l";
    expect(output).toEndWith(reset);
    tty.restore();
    expect(output.split(reset)).toHaveLength(2);
    tty.restore();
    expect(raw).toHaveLength(2);
    expect(input.listenerCount("data")).toBe(0);
  });
}
test("stable row, draft, version check and stale mutation refusal", async () => {
  const s = store();
  const calls: string[] = [];
  const client = {
    call: async (a: string) => {
      calls.push(a);
      return a === "request.get"
        ? {
            id: "r",
            status: "open",
            input: { title: "Выбор", kind: "choice", options: [{ label: "Готово", id: "ok" }] },
          }
        : { accepted: true };
    },
  } as unknown as LiteClient;
  const d = (s.dialog = await prepare(client, s, false));
  d.values[0] = "1";
  expect(preview(d)).toBe("Готово");
  s.accept({ ...doc, sections: [{ ...doc.sections[0]!, items: [{ ...first, id: "two" }, first] }] });
  expect(s.item?.id).toBe(first.id);
  expect(s.dialog?.values).toEqual(["1"]);
  await expect(execute(client, s, d)).rejects.toThrow("не подтверждено");
  d.confirm = true;
  s.status = "stale";
  await expect(execute(client, s, d)).rejects.toThrow();
  expect(calls).toEqual(["request.get"]);
  s.status = "live";
  await execute(client, s, d);
  expect(calls).toEqual(["request.get", "request.get", "request.answer"]);
});
test("lost grants beat late snapshots and expired results disappear offline", async () => {
  const s = store();
  let resolve!: (r: unknown) => void;
  let rpc = new Connection({ home: "." }, s, () => {});
  rpc.client = {
    call: () => new Promise((r) => (resolve = r)),
    close: async () => {},
  } as unknown as LiteClient;
  const pending = rpc.refresh();
  rpc.invalidate({ topic: "surface", at: 1, revoked: true });
  resolve({ state: "ok", value: doc, stamp: {} });
  await pending;
  expect(s.doc).toBeUndefined();
  rpc = new Connection({ home: "." }, s, () => {});
  rpc.client = {
    call: async () => ({ state: "ok", value: doc, stamp: { validUntil: Date.now() + 25 } }),
    close: async () => {},
  } as unknown as LiteClient;
  await rpc.refresh();
  expect(s.doc).toBeDefined();
  await Bun.sleep(45);
  expect(s.doc).toBeUndefined();
  rpc.close();
});
const progress: ProgressSummary = {
  criticalSteps: 3,
  totalWork: 6,
  unit: "turns",
  parallelism: 2,
  toolCalls: 11,
  bottleneck: { id: "a", title: "Build", owner: "dev" },
  tree: [
    {
      id: "a",
      title: "検査",
      state: "active",
      critical: true,
      rounds: 2,
      toolCalls: 6,
      activeTool: "read\x1b[34m",
      owner: "dev",
      children: [{ id: "b", title: "Tests", state: "done", done: 1, total: 2 }],
    },
    { id: "c", title: "Report", state: "waiting", total: 0, done: 0 },
  ],
};
const progressDoc: GlanceDoc = {
  ...doc,
  view: "progress",
  sections: [{ ...doc.sections[0]!, items: [{ ...first, progress }] }],
};

test("tab 6 wraps both ways and keeps live branch activity in narrow and split layouts", () => {
  const s = store();
  for (const key of ["6", "next", "previous"]) {
    s.switchTab(key);
    expect(s.view).toBe(key === "next" ? "home" : "progress");
    expect(s.item).toBeUndefined();
  }
  s.accept(progressDoc);
  for (const width of [22, 44, 91, 92, 155]) {
    const result = render(s, width, 36);
    expect(result).not.toMatch(/[\x1b\u202e]/);
    for (const line of result.split("\r\n")) expect(displayWidth(line)).toBeLessThan(width);
    for (const word of ["Прогресс", "C=3 turns", "├─ ★ 検査", "└─ Tests", "└─ Report", "2r", "6 calls"])
      expect(result).toContain(word);
  }
  s.switchTab("2");
  s.accept({ ...progressDoc, view: "inbox" });
  expect(render(s, 144, 31)).toContain("P=2×");
  expect(render(s, 58, 31)).not.toContain("C=3");
  s.detail = true;
  const detail = render(s, 58, 31);
  expect(detail).toContain("Узкое место · Build @dev");
  expect(detail).toContain("read · @dev");
  s.options.color = true;
  expect(render(s, 58, 31, { COLORTERM: "truecolor" })).toContain("\x1b[1;");
});
test("only bounded branches show a bar, lower bounds never imply parallelism", () => {
  const lines = progressLines({ ...progress, unit: "lower-bound", parallelism: null });
  expect(lines[0]).toContain("P=—");
  expect(lines.filter((l) => l.includes("█"))).toEqual(["│     ██████░░░░░░ 1/2"]);
});
for (const snapshot of [doc, progressDoc])
  test("single plain " + snapshot.view + " over the actual lite protocol", async () => {
    const home = mkdtempSync(import.meta.dir + "/socket-");
    const calls: string[] = [];
    const server = createServer((socket) =>
      socket.on("data", (bytes) => {
        for (const line of bytes.toString().trim().split("\n")) {
          const req = JSON.parse(line);
          calls.push(req.action ?? req.op);
          socket.write(
            JSON.stringify({
              id: req.id,
              ok: true,
              value:
                req.op === "hello"
                  ? {}
                  : { state: "ok", value: req.input?.view === snapshot.view ? snapshot : null, stamp: {} },
            }) + "\n",
          );
        }
      }),
    );
    try {
      await new Promise<void>((resolve) => server.listen(home + "/niwa.sock", resolve));
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          'import {runTui} from "./src/index.ts";process.exitCode=await runTui([process.env.TEST_VIEW,"--global"],{home:process.env.TEST_HOME})',
        ],
        {
          cwd: import.meta.dir + "/..",
          env: { ...process.env, TEST_HOME: home, TEST_VIEW: snapshot.view },
          stdout: "pipe",
          stdin: "ignore",
          stderr: "pipe",
        },
      );
      const output = await new Response(child.stdout).text();
      expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
      if (snapshot.view === "progress")
        expect(output).toBe(encodeProgressHuman(snapshot, { ansi: false }) + "\n");
      else expect(output).toContain("Срочно");
      expect(output).not.toContain("\x1b");
      expect(calls).toEqual(["hello", "surface.read"]);
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
test("pool reconciliation binds evidence and revision and requires advertised command", async () => {
  const s = store();
  const operation = {
    ...first,
    subject: { kind: "operation", id: "op" },
    commands: ["session.operation.resolve"],
  };
  s.accept({ ...doc, sections: [{ ...doc.sections[0]!, items: [operation] }] });
  let submitted: unknown;
  const client = {
    call: async (action: string, input: unknown) => {
      if (action === "session.operation.get") return { revision: 42, state: "uncertain" };
      submitted = input;
      return { state: "queued" };
    },
  } as unknown as LiteClient;
  const d = (s.dialog = await prepare(client, s, false));
  d.values = ["absent", "proof", "нет результата"];
  expect(preview(d)).toBe("absent");
  expect(submitted).toBeUndefined();
  d.confirm = true;
  await execute(client, s, d);
  expect(submitted).toMatchObject({
    operation: "op",
    expectedRev: 42,
    decision: "absent",
    evidenceRef: "proof",
  });
});
test("launch rechecks the exact displayed profile and pool before a single write", async () => {
  const s = store();
  let model = "one";
  let starts = 0;
  const client = {
    call: async (action: string, input: Record<string, string>) => {
      if (action === "session.overview") return { harnesses: [{ name: "profile", model }] };
      if (action === "session.pool.resolve") return { pool: "test", available: true };
      if (action === "session.start") {
        starts++;
        expect(input.operation).toBeTruthy();
        return { session: "s" };
      }
      throw Error(action);
    },
  } as unknown as LiteClient;
  const d = (s.dialog = await prepare(client, s, true));
  d.values = ["task"];
  d.confirm = true;
  model = "two";
  await expect(execute(client, s, d)).rejects.toThrow("условия");
  expect(starts).toBe(0);
  model = "one";
  await execute(client, s, d);
  expect(starts).toBe(1);
});

test("forecast cells stay distinct from facts, hold at the estimate and give way to an overrun", () => {
  const p: ProgressSummary = {
    ...progress,
    unit: "rounds",
    estimatedRounds: 6,
    estimatedCalls: 14,
    toolCalls: 18,
    estimateSource: "history",
    done: 1,
    total: 2,
    tree: [
      { id: "a", title: "Active", state: "active", toolCalls: 31, estimatedCalls: 31 },
      { id: "b", title: "Done", state: "done", rounds: 2, estimatedRounds: 3 },
      { id: "c", title: "Live", state: "active", rounds: 2, activeTool: "read" },
    ],
  };
  const lines = progressLines(p);
  expect(lines).toContain("██████░░░░░░ 1/2");
  expect(lines).toContain("▒▒▒▒▒▒▒▒▒▒░░ ~6/6r · история");
  expect(lines).toContain("! 18/~14 +4 calls · история");
  expect(lines.join("\n")).toContain("▒▒▒▒▒▒▒▒▒▒▒░ ~31/31 calls");
  expect(lines.join("\n")).toContain("████████████ ~2/3r");
  expect(lines.at(-1)).toBe("└─ Live · active · 2r · read");
  const snapshot = {
    ...progressDoc,
    sections: [{ ...doc.sections[0]!, items: [{ ...first, progress: p }] }],
  };
  const s = new Store(parseArgs(["progress", "--no-color"]));
  s.accept(snapshot);
  expect(render(s, 60, 30)).not.toMatch(/\x1b|99%|100%/);
  s.options.color = true;
  expect(render(s, 60, 30, { COLORTERM: "truecolor" })).toMatch(/\x1b\[1;[^m]+m! 18\/~14/);
  expect(plain(snapshot)).toContain("18/~14 calls");
  expect(plain(snapshot)).not.toContain("\x1b");
});
