// How the CLI reads what a host answered: by the schemas the host answers with, not by guards of its own.

import { expect, test } from "bun:test";

import { renderAnswer } from "@niwa-labs/cli";

const RECORD = {
  id: "r1",
  seq: 7,
  stream: "main",
  type: "note.written",
  schema: 1,
  data: { text: "hello" },
  actor: { kind: "host" },
  cause: null,
  root: "r1",
  at: 1,
};

test("a read of records is printed as records, with the position to read after", () => {
  const out = renderAnswer({ records: [RECORD], next: 7 }, "text");
  expect(out).toContain("note.written");
  expect(out).toContain("next: 7");
});

test("a trace is printed with the depth of each record", () => {
  const shallow = renderAnswer([{ ...RECORD, depth: 0 }], "text");
  const deep = renderAnswer([{ ...RECORD, depth: 2 }], "text");
  expect(deep).toBe(`    ${shallow}`);
  expect(deep).toContain("note.written");
});

test("a list of records without a depth is printed as records", () => {
  const out = renderAnswer([RECORD], "text");
  expect(out).toContain("note.written");
  expect(out).not.toContain("next:");
});

test("empty niwa.causes and niwa.trace render distinct direction-accurate messages", () => {
  expect(renderAnswer([], "text", "niwa.causes")).toBe("no recorded causes");
  expect(renderAnswer([RECORD], "text", "niwa.causes")).toContain("note.written");
  expect(renderAnswer([], "text", "niwa.trace")).toBe("nothing grew from that record");
  expect(renderAnswer([], "text")).toBe("no records");
  expect(renderAnswer([], "json", "niwa.causes")).toBe("[]");
});

test("a value that only looks like a read is printed as the value it is", () => {
  const looksLikeRead = { records: [{ id: "r1", seq: "seven", type: 3 }], next: 1 };
  const out = renderAnswer(looksLikeRead, "text");
  expect(out).toBe("records:\n  - id: r1\n    seq: seven\n    type: 3\nnext: 1");
});

test("a value that only looks like a description is printed as the value it is", () => {
  const out = renderAnswer({ actions: ["a"], types: ["b"] }, "text");
  expect(out).toBe("actions: a\ntypes: b");
});

test("nested objects, empty collections, and scalar arrays render cleanly in text mode", () => {
  const out = renderAnswer(
    {
      items: [
        { id: "wf-1", tags: ["fast", "local"], builtin: { plugin: "pstack", name: "eval" } },
        { id: "wf-2", tags: [], meta: {} },
      ],
      total: 2,
    },
    "text",
  );
  expect(out).toBe(
    [
      "items:",
      "  - id: wf-1",
      "    tags: fast, local",
      "    builtin:",
      "      plugin: pstack",
      "      name: eval",
      "  - id: wf-2",
      "    tags: []",
      "    meta: {}",
      "total: 2",
    ].join("\n"),
  );
});

test("a description is printed as the list of actions and types", () => {
  const description = {
    actions: [
      {
        name: "note.add",
        description: "Adds a note.",
        recovery: "repeat",
        effect: "write",
        input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        output: { type: "object" },
      },
    ],
    types: [{ name: "note.written", version: 1, schema: { type: "object" } }],
  };
  const out = renderAnswer(description, "text");
  expect(out).toContain("note.add");
  expect(out).toContain("text: string");
  expect(out).toContain("note.written (v1)");
});

test("json format is compact without indentation and paged trace/causes render cleanly", () => {
  expect(renderAnswer({ ok: true, count: 2 }, "json")).toBe('{"ok":true,"count":2}');
  expect(renderAnswer(undefined, "json")).toBe("null");

  const pagedTrace = renderAnswer(
    { nodes: [{ ...RECORD, depth: 1 }], depthCapped: true, nextCursor: "cur_1" },
    "text",
    "niwa.trace",
  );
  expect(pagedTrace).toContain("note.written");
  expect(pagedTrace).toContain("depthCapped: true");
  expect(pagedTrace).toContain("nextCursor: cur_1");

  const emptyCauses = renderAnswer({ nodes: [] }, "text", "niwa.causes");
  expect(emptyCauses).toBe("no recorded causes");

  const compactDescribe = renderAnswer(
    {
      actions: [
        {
          name: "note.add",
          description: "Add a note.",
          recovery: "repeat",
          effect: "write",
        },
      ],
      generatedFamilies: [{ prefix: "flow.", count: 2 }],
    },
    "text",
  );
  expect(compactDescribe).toContain("note.add");
  expect(compactDescribe).toContain("flow.* (2)");

  const pagedStatus = renderAnswer(
    {
      pid: 42,
      home: "/tmp/niwa",
      seq: 10,
      pluginCount: 25,
      plugins: [{ name: "alpha" }],
      nextCursor: "cur_status_2",
      hasMore: true,
    },
    "text",
  );
  expect(pagedStatus).toContain("alpha");
  expect(pagedStatus).toContain("nextCursor: cur_status_2");
});
