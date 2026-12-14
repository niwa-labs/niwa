import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { renderBriefCardHtml, BRIEF_CARD_BUILD_HASH } from "../src/brief-card-html.ts";
const html = renderBriefCardHtml();
test("public artifact has a deterministic content address and no ambient authority", () => {
  expect(html).toBe(renderBriefCardHtml('"><script>'));
  expect(BRIEF_CARD_BUILD_HASH).toBe(
    createHash("sha256").update(html.replace(BRIEF_CARD_BUILD_HASH, "__BUILD_HASH__")).digest("hex").slice(0, 12),
  );
  expect(html).not.toMatch(
    /<(button|form|input|textarea|iframe|object|embed)|innerHTML|outerHTML|document.write|eval|new Function|createElement\(["']script|update.model.context|fetch\(|cookie|token|viewer|localStorage|authorization|setInterval|setTimeout/i,
  );
  expect(html).toContain(
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none';",
  );
  expect(html.match(/<script/g)).toHaveLength(1);
  expect([...html.matchAll(/method:\s*"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([
    "tools/call",
    "ui/initialize",
    "ui/notifications/initialized",
    "ui/open-link",
  ]);
});
test("one global snapshot, late results cannot replace notifications, hostile text remains text", () => {
  const sent: any[] = [];
  const parent = { postMessage: (v: unknown) => sent.push(v) };
  let notify: (e: unknown) => void;
  const window = { parent, addEventListener: (_: string, fn: typeof notify) => (notify = fn) };
  const texts: string[] = [];
  let click: (event: { preventDefault: () => void }) => void = () => {};
  const element = () => ({
    addEventListener(_: string, fn: typeof click) {
      click = fn;
    },
    dataset: {},
    childNodes: [],
    append() {},
    set textContent(v: string) {
      texts.push(v);
    },
  });
  const root = element();
  const document = { documentElement: root, getElementById: () => root, createElement: element };
  runInNewContext(html.split("<script>")[1]!.split("</script>")[0]!, { window, document, TextEncoder, URL });
  function send(data: unknown, source: unknown = parent) {
    notify({ source, data: { jsonrpc: "2.0", ...(data as object) } });
  }
  const init = { id: sent[0].id, result: { hostContext: { theme: "dark", entrypoint: "global" } } };
  send(init, {});
  expect(sent).toHaveLength(1);
  send(init);
  send(init);
  const calls = sent.filter((s) => s.method === "tools/call");
  expect(calls).toHaveLength(1);
  expect(calls[0].params.name).toBe("niwa_open");
  const payload = {
    schemaVersion: 1,
    cockpitUrl: "http://127.0.0.1/?view=home",
    title: "<img onerror=evil>",
    asOf: Date.now(),
    sections: [
      {
        items: [
          { severity: "act", title: "item", measures: [{ kind: "capacity", used: 1, limit: null, unit: "u" }] },
        ],
      },
    ],
  };
  send({ method: "ui/notifications/tool-result", params: { structuredContent: payload } });
  send({ id: calls[0].id, result: { structuredContent: { ...payload, title: "old" } } });
  click({ preventDefault() {} });
  expect(sent.at(-1)).toMatchObject({ method: "ui/open-link", params: { url: payload.cockpitUrl } });
  expect(texts).toContain(payload.title);
  expect(texts).not.toContain("old");
  expect(texts).toContain("1 / ∞ u");
});

test("read-only tree uses literal text nodes, three levels, finite totals and loopback links", () => {
  const sent: any[] = [];
  const parent = { postMessage: (v: unknown) => sent.push(v) };
  let notify!: (e: unknown) => void;
  const window = { parent, addEventListener: (_: string, fn: typeof notify) => (notify = fn) };
  class Element {
    textContent = "";
    style = { width: "" };
    className = "";
    href = "";
    value?: number;
    max?: number;
    childNodes: Element[] = [];
    constructor(readonly tag: string) {}
    append(...children: Element[]) {
      this.childNodes.push(...children);
    }
    addEventListener() {}
    flat(): Element[] {
      return [this, ...this.childNodes.flatMap((c) => c.flat())];
    }
  }
  const root = new Element("main");
  const document = {
    documentElement: root,
    getElementById: () => root,
    createElement: (tag: string) => new Element(tag),
  };
  runInNewContext(html.split("<script>")[1]!.split("</script>")[0]!, { window, document, TextEncoder, URL });
  const hostile = '<img src=x onerror="bad()">';
  const progress = {
    unit: "steps",
    criticalSteps: 2,
    totalWork: 6,
    parallelism: 3,
    toolCalls: 13,
    done: 0,
    total: 5,
    bottleneck: { id: "a", title: hostile, owner: hostile },
    tree: [
      {
        id: "a",
        title: hostile,
        state: "active",
        critical: true,
        activeTool: hostile,
        owner: hostile,
        rounds: 4,
        toolCalls: 10,
        total: 0,
        done: 0,
        children: [
          {
            id: "b",
            title: "Tests",
            state: "waiting",
            children: [
              {
                id: "c",
                state: "done",
                title: "Ready",
                done: 1,
                total: 1,
                children: [{ id: "d", state: "failed", title: "Too deep" }],
              },
            ],
          },
        ],
      },
      ...["failed", "skipped", "blocked"].map((state) => ({ state, title: state, id: state })),
    ],
  };
  function renderCard(host: string, p: object = progress) {
    root.childNodes = [];
    const card = {
      schemaVersion: 1,
      asOf: Date.now(),
      cockpitUrl: "http://" + host + "/",
      sections: [{ items: [{ title: "work", progress: p }] }],
    };
    notify({
      source: parent,
      data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: card } },
    });
    return root.flat();
  }
  const nodes = renderCard("niwa-studio-42.localhost");
  const strings = nodes.map((n) => n.textContent);
  for (const text of [
    "C=2 steps · W=6 · P=3× · 13 calls",
    "◆ Узкое место · " + hostile + " @" + hostile,
    "★ ",
    "● " + hostile,
    "4r · 10 calls · " + hostile + " · @" + hostile,
    "◷ Tests",
    "✓ Ready",
    "× failed",
    "– skipped",
    "! blocked",
  ])
    expect(strings).toContain(text);
  expect(strings.join("")).not.toContain("Too deep");
  expect(nodes.some((n) => n.tag === "img")).toBe(false);
  expect(nodes.filter((n) => n.tag === "progress").map((n) => [n.value, n.max])).toEqual([
    [0, 5],
    [1, 1],
  ]);
  expect(nodes.filter((n) => n.tag === "ul")).toHaveLength(3);
  expect(nodes.find((n) => n.tag === "li")?.className).toBe("critical");
  expect(nodes.find((n) => n.tag === "a")?.href).toBe("http://niwa-studio-42.localhost/");
  for (const bad of [
    "niwa-.localhost",
    "niwa-" + "x".repeat(33) + ".localhost",
    "niwa-app.localhost.invalid",
    "x.localhost",
    "x@localhost",
  ])
    expect(renderCard(bad).some((n) => n.tag === "a")).toBe(false);
  const lower = renderCard("[::1]", { ...progress, total: 0, unit: "lower-bound", tree: [] });
  expect(lower.some((n) => n.tag === "progress")).toBe(false);
  expect(lower.some((n) => n.textContent.includes("P=—"))).toBe(true);
  expect(nodes.some((n) => n.className === "forecast-track")).toBe(false);
  const forecast = renderCard("localhost", {
    ...progress,
    unit: "rounds",
    estimatedRounds: 6,
    estimatedCalls: 10,
    estimateSource: "history",
    tree: [
      { title: "Run", state: "active", toolCalls: 1, estimatedCalls: 1, rounds: 5, estimatedRounds: 6 },
      { title: "Ready", state: "done", toolCalls: 5, estimatedCalls: 6 },
      { title: "Live", state: "active", toolCalls: 4, estimatedCalls: hostile },
    ],
  });
  const labels = forecast.map((n) => n.textContent);
  expect(labels).toContain("! 13/~10 вызовов");
  expect(labels).toContain("+3");
  expect(labels).toContain("~6/6 р.");
  expect(labels).toContain("4 calls");
  expect(forecast.filter((n) => n.tag === "progress")).toHaveLength(1);
  expect(
    forecast
      .find((n) => n.className === "forecast overrun")
      ?.childNodes.some((n) => n.className === "forecast-track"),
  ).toBe(false);
  const held = forecast.filter((n) => n.className === "held").map((n) => parseFloat(n.style.width));
  expect(held).toEqual([(5 / 6) * 100, 0, (5 / 6) * 100]);
  expect(forecast.find((n) => n.className === "complete")?.style.width).toBe("100%");
  expect(sent.map((v) => v.method)).toEqual(["ui/initialize"]);
});

test("the brief header contains a self-contained, inert inline emblem", () => {
  const header = html.match(/<header class="brand">.*?<\/header>/)?.[0] ?? "";
  expect(header).toContain("<svg");
  expect(header).toContain("#1CCDD2");
  expect(header).not.toMatch(/<script|https?:|href=|<button|<form|on\w+=/i);
});
