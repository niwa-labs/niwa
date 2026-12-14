import { expect, test } from "bun:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import {
  CommandConfirm,
  DiscussDraft,
  GlanceView,
  MeasureChip,
  TopicHub,
  canonical,
  defineScreen,
  formatMeasure,
  stableKey,
  target,
  type GlanceDoc,
  type NiwaClient,
} from "../src/index.ts";
const item = {
  id: "a",
  severity: "urgent",
  title: "Решить сейчас",
  short: "Решить",
  origin: "system",
  subject: { kind: "session", id: "s" },
  open: target.entity("session", "s"),
  commands: [],
  measures: [],
} as const;
const doc: GlanceDoc = {
  view: "home",
  scope: { kind: "global" },
  audience: "owner",
  asOf: 1000,
  sections: [
    {
      id: "work",
      title: "Работа",
      total: 9,
      items: Array.from({ length: 9 }, (_, i) => ({ ...item, id: String(i) })),
      status: "fresh",
      more: target.view("inbox"),
    },
  ],
};
test("density, text severity and exact overflow", () => {
  for (const [layout, more] of [
    ["card", 6],
    ["pane", 1],
    ["full", 0],
  ] as const) {
    const html = render(<GlanceView doc={doc} layout={layout} />);
    expect(html.match(/! Срочно/g)).toHaveLength(9 - more);
    if (more) expect(html).toContain("Ещё " + more);
  }
});
test("faults, stale snapshots and empty states are distinct", () => {
  for (const [status, label] of [
    ["unavailable", "Повторить"],
    ["stale", "проверено"],
    ["fresh", "Пока нет событий"],
  ] as const) {
    const html = render(
      <GlanceView doc={{ ...doc, sections: [{ id: "q", status, total: 0, items: [] }] }} onRetry={() => {}} />,
    );
    expect(html).toContain(label);
  }
});
test("capacity, progress, money, due and age", () => {
  for (const [limit, label] of [
    [0, "0"],
    [null, "∞"],
    [NaN, "?"],
    [4, "4"],
  ] as const) {
    const html = render(<MeasureChip measure={{ kind: "capacity", used: 1, limit, unit: "слот" }} />);
    expect(html).toContain("1 / " + label);
    expect(html.includes("<progress")).toBe(limit === 4);
  }
  expect(formatMeasure({ kind: "time", meaning: "due", at: 61000 }, 1000)).toContain("через 1 мин");
  expect(formatMeasure({ kind: "time", meaning: "since", at: 0 }, 120000)).toBe("2 мин назад");
  expect(formatMeasure({ kind: "phase", name: "Тест", step: 0, total: 3 })).toBe("Тест 0 / 3");
  expect(formatMeasure({ kind: "money", amount: "0.001", currency: "USD" })).toBe("$0.001");
});
test("preview is explicit and copy-only without a recipient transport", () => {
  let count = 0;
  const draft = { text: "контекст", refs: [item.subject] };
  expect(render(<DiscussDraft draft={draft} />)).toContain("Скопировать");
  const html = render(
    <DiscussDraft
      draft={{ ...draft, recipient: { kind: "session", id: "s" } }}
      onSend={() => {
        count++;
      }}
    />,
  );
  expect(html).toContain("niwa://entity/session/s");
  expect(html).toContain("session.send");
  expect(
    render(
      <CommandConfirm
        target="s"
        effect="Ответ"
        version={5}
        onConfirm={() => {
          count++;
        }}
        onCancel={() => {}}
      />,
    ),
  ).toContain("версии 5");
  expect(count).toBe(0);
});
test("keys are stable, navigation accepts only canonical targets", () => {
  expect(stableKey({ b: [1, 2], a: 2 })).toBe(stableKey({ a: 2, b: [1, 2] }));
  expect(() => canonical("javascript:alert(1)")).toThrow();
  expect(canonical("niwa://entity/session/s")).toEqual(item.open);
  expect(defineScreen({ id: "one", component: () => null, title: "One" }).layouts).toEqual(["full", "pane"]);
});
test("topic hub shares listeners, releases capacity and caps distinct keys", () => {
  let count = 0;
  const hub = new TopicHub({
    on() {
      count++;
      return () => {
        count--;
      };
    },
  } as unknown as NiwaClient);
  const off = hub.listen("0", () => {});
  const other = hub.listen("0", () => {});
  for (let i = 1; i < 32; i++) hub.listen(String(i), () => {});
  expect(count).toBe(32);
  expect(hub.listen("33", () => {})).toBeUndefined();
  off?.();
  expect(count).toBe(32);
  other?.();
  expect(count).toBe(31);
  expect(hub.listen("33", () => {})).toBeFunction();
});

import { CriticalPathStrip, ProgressTree, type ProgressSummary, type ProgressNode } from "../src/index.ts";

const branch: ProgressNode = {
  id: "a",
  title: "Build <demo>",
  state: "active",
  critical: true,
  owner: "builder",
  activeTool: "read_file",
  rounds: 2,
  toolCalls: 10,
  children: [
    {
      id: "b",
      title: "Review",
      state: "waiting",
      children: [
        {
          id: "c",
          title: "Check",
          state: "done",
          done: 1,
          total: 1,
          children: [{ id: "deep", title: "Too deep", state: "skipped" }],
        },
      ],
    },
  ],
};
const progress: ProgressSummary = {
  criticalSteps: 4,
  totalWork: 9,
  unit: "rounds",
  parallelism: 2.25,
  toolCalls: 15,
  done: 0,
  total: 4,
  bottleneck: { id: "a", title: "Build", owner: "builder" },
  tree: [branch],
};
test("critical path summary preserves zero and separates estimates from bounded work", () => {
  const html = render(<CriticalPathStrip progress={progress} />);
  for (const label of ["C=4 rounds", "W=9", "P=2.25×", "15 calls", "Узкое место · Build @builder", "0/4"])
    expect(html).toContain(label);
  expect(html).toContain('<progress value="0" max="4"');
  for (const p of [
    { ...progress, unit: "lower-bound" as const, total: 0 },
    { ...progress, parallelism: null, done: undefined },
  ]) {
    const unknown = render(<CriticalPathStrip progress={p} />);
    expect(unknown).toContain("P=—");
    expect(unknown).not.toContain("<progress");
  }
});
test("three levels, branch activity, all states and explicit critical marker", () => {
  const tree = [
    ...progress.tree,
    ...(["blocked", "failed", "skipped"] as const).map((state) => ({ id: state, title: state, state })),
  ];
  const html = render(<ProgressTree progress={{ ...progress, tree }} showSummary={false} />);
  for (const word of [
    "★",
    "✓ Готово",
    "● В работе",
    "◷ Ожидает",
    "! Заблокировано",
    "× Ошибка",
    "– Пропущено",
    "2r",
    "10 calls",
    "read_file",
    "@builder",
    "Build &lt;demo&gt;",
    "Check",
  ])
    expect(html).toContain(word);
  expect(html).not.toContain("Too deep");
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
  expect(html.match(/<progress/g)).toHaveLength(1);
});
test("glance summaries in every density keep disclosures outside navigation buttons", () => {
  const snapshot = { ...doc, sections: [{ ...doc.sections[0]!, items: [{ ...item, progress }] }] };
  for (const layout of ["pane", "full", "card"] as const) {
    const html = render(<GlanceView doc={snapshot} layout={layout} />);
    expect(html).toContain('data-layout="' + layout + '"');
    expect(html).toContain("C=4 rounds");
    expect(html.includes("</button><details")).toBe(layout !== "card");
  }
});

test("forecast keeps its last step open, independent of bounded facts and overruns", () => {
  const html = render(
    <ProgressTree
      progress={{
        ...progress,
        done: 2,
        total: 4,
        estimatedCalls: 15,
        estimatedRounds: 12,
        estimateSource: "history",
        tree: [
          { ...branch, children: [], estimatedCalls: 8, estimatedRounds: 2, estimateSource: "plan" },
          { id: "finished", state: "done", title: "Done", estimatedCalls: 12, toolCalls: 8 },
        ],
      }}
    />,
  );
  expect(html.match(/<progress/g)).toHaveLength(1);
  expect(html).toContain('value="2" max="4"');
  expect(html).toContain("~15/15 вызовов");
  expect(html).toContain("~9/12 р.");
  expect(html).toContain('data-complete="false" style="width:93.333');
  expect(html).toContain('data-complete="false" style="width:50%"');
  expect(html).toContain('data-complete="true" style="width:100%"');
  expect(html).toContain("Оценка по истории");
  expect(html).toContain("Оценка превышена по плану");
  expect(html).toContain("! 10/~8 вызовов");
  expect(html).toContain("+2");
  expect(html.match(/class="cpm-track"/g)).toHaveLength(4);
  const unknown = render(
    <CriticalPathStrip progress={{ ...progress, unit: "steps", total: 0, estimatedRounds: 3 }} />,
  );
  expect(unknown).toContain("~3 р.");
  expect(unknown).not.toContain("cpm-track");
  expect(render(<CriticalPathStrip progress={progress} />)).not.toContain("cpm-forecast");
});
