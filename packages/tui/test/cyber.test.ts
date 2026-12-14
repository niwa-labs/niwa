import { test, expect } from "bun:test";
import type { LiteClient } from "@niwa-labs/client/lite";
import type { GlanceDoc, Item } from "@niwa-labs/surface";
import { Keys } from "../src/keys.ts";
import { Store, parseArgs, mouseKey, surfaceView, views } from "../src/state.ts";
import { render } from "../src/render.ts";
import { depth, palette, width, wrap } from "../src/style.ts";
import { sprite, mascot, memberMood, toolMood } from "../src/mascot.ts";
import { frameWrite } from "../src/terminal.ts";
import { forecast, gauge, pulse, pools, waterfall } from "../src/charts.ts";
import { previewStage, readTelemetry } from "../src/telemetry.ts";
import { Connection } from "../src/rpc.ts";

const item: Item = {
  id: "a",
  title: "👩‍💻 部署 e\u0301".repeat(12),
  short: "Нужен ответ",
  origin: "agent",
  severity: "act",
  open: { type: "entity", ref: { kind: "session", id: "a" } },
  subject: { kind: "session", id: "a" },
  measures: [],
  commands: [],
};
const doc: GlanceDoc = {
  view: "home",
  scope: { kind: "global" },
  audience: "owner",
  asOf: 1,
  sections: [
    { id: "continue", status: "fresh", items: [item, { ...item, id: "b", short: "Second" }], total: 2 },
  ],
};
const env = { COLORTERM: "truecolor" };
function sample(view: string) {
  const s = new Store({ ...parseArgs([view]), color: true });
  s.accept({ ...doc, view });
  s.telemetry = {
    host: { seq: 199, uptimeMs: 96000, pluginCount: 16 },
    summary: { activeFinite: 2, capFinite: 5, coolingAccounts: 1 },
    target: "niwa://entity/session/a",
    url: "http://localhost:8123/",
    pools: [
      {
        id: "main",
        gate: "open",
        active: 2,
        cap: 5,
        lanes: [{ id: "dev", active: 1, cap: 3, gate: "cooling", untilMs: Date.now() + 10000 }],
      },
    ],
  };
  s.samples = [0, 1, 7, 3, 9];
  return s;
}
test("every layout clips styled graphemes and reflows on resize", () => {
  for (const view of views) {
    const s = sample(view);
    s.demo = view === "missions";
    for (const [w, h] of [
      [160, 44],
      [136, 30],
      [110, 32],
      [96, 23],
      [76, 24],
      [48, 18],
      [22, 9],
      [8, 4],
      [1, 1],
    ] as const) {
      const out = render(s, w, h, env);
      const lines = out.split("\r\n");
      expect(lines.length).toBeLessThanOrEqual(h);
      for (const row of lines) expect(width(row)).toBeLessThanOrEqual(w);
      expect(out.includes("███╗")).toBe(w >= 136 && h >= 30);
      if (h >= 18) expect(out).toContain("◈ NIWA");
    }
    s.options.compact = true;
    expect(render(s, 160, 44, env)).not.toContain("███╗");
  }
  expect(wrap("👩‍💻界e\u0301", 2)).toEqual(["👩‍💻", "界", "e\u0301"]);
});
test("color modes, OSC labels and synchronized frame envelope", () => {
  expect(depth(true, { TERM: "xterm-256color" })).toBe(8);
  expect(depth(true, { TERM_PROGRAM: "iTerm.app" })).toBe(24);
  expect(depth(true, { TERM: "xterm" })).toBe(4);
  expect(depth(true, { COLORTERM: "24bit", NO_COLOR: "" })).toBe(0);
  const s = sample("inbox"),
    body = render(s, 160, 44, env);
  expect(body).toContain("38;2;147;210;255");
  expect(body).toContain("\x1b]8;;http://localhost:8123/\x07");
  expect(body).toContain("\x1b]8;;\x07");
  expect(body).not.toContain("niwa://");
  expect(frameWrite(body)).toStartWith("\x1b[?2026h");
  expect(frameWrite(body)).toEndWith("\x1b[?2026l");
  expect(render(s, 110, 32, { NO_COLOR: "1" })).not.toContain("\x1b");
  expect(render(s, 110, 32, { TERM: "xterm-256color" })).toContain("38;5;");
  expect(render(s, 110, 32, { TERM: "xterm" })).not.toContain("38;2;");
  s.move(1);
  expect(render(s, 110, 32, env)).not.toContain("\x1b]8;");
});
test("SGR split clicks, release suppression and independent list/detail wheel", () => {
  const s = sample("inbox");
  render(s, 110, 32);
  const parser = new Keys((k) => {
    const tab = mouseKey(s, k);
    if (tab) s.switchTab(tab);
  });
  const hit = s.hits.find((h) => h.kind === "row" && h.id === "b")!;
  parser.feed("\x1b[<0;");
  parser.feed(hit.x + ";" + hit.y + "M\x1b[<0;3;4m");
  expect(s.item?.id).toBe("b");
  parser.feed("\x1b[<64;3;4M");
  expect(s.item?.id).toBe("a");
  parser.feed("\x1b[<65;100;5M");
  expect(s.offset).toBe(1);
  const tab = s.hits.find((h) => h.kind === "tab" && h.key === "5")!;
  parser.feed("\x1b[<0;" + tab.x + ";" + tab.y + "M");
  expect(s.view).toBe("missions");
  s.demo = true;
  const frame = render(s, 160, 44, env);
  expect(frame).toContain("ДЕМО");
  expect(frame).toContain("cargo test");
  expect(frame).toContain("Критический путь");
  const agent = s.hits.find((h) => h.kind === "agent" && h.id === "Rin")!;
  parser.feed("\x1b[<0;" + agent.x + ";" + agent.y + "M");
  expect(s.agent).toBe("Rin");
  parser.close();
});
test("Studio seed, seven silhouettes, animated props, moods and plain fallback", () => {
  expect(mascot("m1", "猫", "worker")).toEqual({
    seed: 4117370467,
    body: "bean",
    color: "#87bcff",
    eyes: "focused",
    tuft: 0,
    smile: 1,
    phase: 0,
  });
  const species = new Map<string, string>();
  for (let i = 0; i < 100; i++) {
    const t = mascot("m", "member" + i, "worker");
    if (species.has(t.body)) continue;
    const mono = sprite(t, "run", 0, palette(0)).join("\n");
    expect(mono).toMatch(/[▀▄]/);
    expect(mono).not.toContain("\x1b");
    expect(sprite(t, "waiting", 3, palette(24)).join("")).toContain("zZ");
    expect(sprite(t, "run", 4, palette(0)).join("\n")).not.toBe(mono);
    species.set(t.body, mono);
  }
  expect(species.size).toBe(7);
  expect(new Set(species.values()).size).toBe(7);
  expect(memberMood({ state: "working" }, "cargo test")).toBe("run");
  expect(memberMood({ state: "working", wait: { kind: "operation-wait" } })).toBe("operation-wait");
  expect(toolMood("applyPatch")).toBe("edit");
});
test("real chart samples, fractional capacity, forecast hold and timed lanes", () => {
  const p = palette(0);
  expect(pulse([1, 2, 8], 8).braille).toMatch(/^[⠀-⣿]{3}$/);
  expect(pulse([1, 2, 8], 8).bars).toBe("▁▂█");
  expect(gauge(0.375, 4)).toBe("█▌░░");
  const values = pools(sample("ops").telemetry, p, 48).join("\n");
  expect(values).toContain("Слоты 2/5");
  expect(values).toContain("1/3  cooling");
  expect(forecast(14, 14, false, p)).toContain("▒░");
  expect(forecast(14, 14, true, p)).toContain("████████████");
  expect(forecast(18, 14, false, p)).toContain("! 18/~14 +4");
  expect(forecast(1, undefined, false, p)).toBe("");
  expect(waterfall(previewStage(0).metrics!, p, 44).join("\n")).toContain("★ Kyo");
});
test("lite telemetry joins mission metrics, roster and board and tolerates missing plugins", async () => {
  const responses: Record<string, unknown> = {
    "swarm.list": { items: [{ mission: "one" }, { mission: "two" }] },
    "swarm.snapshot": { metrics: previewStage(0).metrics, boardSeq: 3 },
    "session.list": { sessions: [{ ref: "Rin 1", state: "idle" }] },
    "web.endpoint": { available: true, url: "https://bad.example/" },
  };
  const client = {
    call: async (name: string, args: Record<string, unknown>) => {
      if (name === "swarm.read")
        return args.status
          ? {
              roster: [
                { name: "A", role: "worker", id: "x", state: "working", activeTool: { name: "read" } },
              ],
            }
          : { items: [{ seq: 3, preview: "ok" }] };
      if (!(name in responses)) throw Error("unavailable");
      return responses[name];
    },
  } as unknown as LiteClient;
  const t = await readTelemetry(client, doc.scope, true, "two");
  expect(t.mission?.mission).toBe("two");
  expect(t.agents?.[0]?.mood).toBe("read");
  expect(t.posts?.[0]?.preview).toBe("ok");
  expect(t.url).toBeUndefined();
  expect(t.summary).toBeUndefined();
  delete responses["swarm.list"];
  expect((await readTelemetry(client, doc.scope, true)).agents?.[0]?.name).toBe("Rin");
  expect(surfaceView(parseArgs(["work"]).view)).toBe("home");
  expect(surfaceView(parseArgs(["pools"]).view)).toBe("ops");
});
test("revoked access discards late optional telemetry", async () => {
  const s = sample("inbox"),
    rpc = new Connection({ home: "." }, s, () => {});
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  rpc.client = {
    call: async () => {
      await pending;
      return { seq: 88 };
    },
    close: async () => {},
  } as unknown as LiteClient;
  const task = rpc.sample();
  rpc.invalidate({ topic: "surface", at: 1, revoked: true });
  release();
  await task;
  expect(s.telemetry).toEqual({});
});

test("live member speech, safe endpoint, journal deltas and cleanup on close", async () => {
  const s = sample("missions");
  const rpc = new Connection({ home: "." }, s, () => {});
  let notify!: (frame: unknown) => void;
  let closed = 0,
    seq = 200;
  const responses: Record<string, unknown> = {
    "web.endpoint": { available: true, origin: "http://localhost:8123", url: "http://localhost:8123/t" },
    "swarm.list": { items: [{ mission: "m", title: "Mission" }] },
    "swarm.read": { roster: [{ id: "a", session: "s-1", name: "Rin", role: "worker", state: "working" }] },
  };
  rpc.client = {
    call: async (action: string) =>
      action === "niwa.host.status" ? { seq: seq++, pluginCount: 3, uptimeMs: 42 } : responses[action],
    subscribe: async (channel: string, callback: typeof notify) => {
      expect(channel).toBe("session:s-1");
      notify = callback;
      return () => closed++;
    },
    close: async () => {},
  } as unknown as LiteClient;
  await rpc.sample();
  await rpc.sample();
  expect(s.samples.at(-1)).toBe(1);
  expect(s.telemetry.url).toBe("http://localhost:8123/t");
  notify({ data: { event: { kind: "tool-call", name: "read_file" } } });
  expect(s.telemetry.agents![0]?.mood).toBe("read");
  notify({ data: { event: { kind: "tool-result" } } });
  notify({ data: { event: { kind: "delta", text: "Привет" } } });
  expect(render(s, 110, 32, env)).toContain("Привет");
  rpc.close();
  expect(closed).toBe(1);
  notify({ data: { event: { kind: "delta", text: "late" } } });
  expect(s.telemetry).toEqual({});
});

test("watch anomalies on sessions do not spawn phantom mascots and adjacent labels keep spacing", () => {
  const s = sample("home");
  s.demo = false;
  s.telemetry = {};
  s.doc = {
    view: "home",
    scope: { kind: "global" },
    audience: "owner",
    asOf: Date.now(),
    sections: [
      {
        id: "changes",
        title: "Changes",
        status: "fresh",
        total: 2,
        items: [
          {
            id: "watch.anomaly:session:a",
            slice: "watch.anomalies",
            subject: { kind: "session", id: "s-1" },
            severity: "urgent",
            short: "stuck session",
            title: "Stuck (silent): session codex/1",
            origin: "agent",
            measures: [],
            open: { type: "entity", ref: { kind: "session", id: "s-1" } },
            commands: [],
          },
          {
            id: "watch.anomaly:session:b",
            slice: "watch.anomalies",
            subject: { kind: "session", id: "s-2" },
            severity: "urgent",
            short: "stuck session",
            title: "Stuck (silent): session codex/2",
            origin: "agent",
            measures: [],
            open: { type: "entity", ref: { kind: "session", id: "s-2" } },
            commands: [],
          },
        ],
      },
    ],
  };
  const out = render(s, 140, 36, env);
  expect(s.hits.filter((h) => h.kind === "agent")).toEqual([]);
  expect(out).not.toContain("zZ");

  // Running sessions DO render as active mascots with at least a 2-col label gap between neighbors.
  s.doc = {
    ...s.doc,
    sections: [
      {
        id: "continue",
        title: "Continue",
        status: "fresh",
        total: 2,
        items: [
          {
            id: "session:1",
            slice: "sessions.running",
            subject: { kind: "session", id: "s-1" },
            severity: "info",
            short: "codex-astra-alpha-longname",
            title: "codex-astra-alpha-longname",
            origin: "agent",
            measures: [],
            open: { type: "entity", ref: { kind: "session", id: "s-1" } },
            commands: [],
          },
          {
            id: "session:2",
            slice: "sessions.running",
            subject: { kind: "session", id: "s-2" },
            severity: "info",
            short: "claude-sonnet-beta-longname",
            title: "claude-sonnet-beta-longname",
            origin: "agent",
            measures: [],
            open: { type: "entity", ref: { kind: "session", id: "s-2" } },
            commands: [],
          },
        ],
      },
    ],
  };
  const liveOut = render(s, 90, 32, { NO_COLOR: "1" });
  expect(s.hits.filter((h) => h.kind === "agent").length).toBe(2);
  expect(liveOut).not.toMatch(/codex-astra[^\s]*claude-sonnet/);
});
