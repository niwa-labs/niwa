import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { owner, record } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { connectAsOwner, createNiwa, eventually, requests, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  QuestionName,
  requestAnswer,
  requestCancel,
  requestCreate,
  requestFind,
  requestGet,
  requestList,
  requestOpen,
} from "../src/index.ts";

const Trigger = record("reqtest.trigger", z.object({ label: z.string() }));

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

test("request.create returns { id, status: 'open' } without blocking even inside a handler step", async () => {
  const home = await tempHome();
  homes.push(home);
  const createdIds: string[] = [];

  const host = createNiwa({ home: home.path });
  host.use(requests());
  host.use(
    plugin("reqtest", (api) => {
      api.declare(Trigger);
      api.on(Trigger, async (data, ctx) => {
        const res = await ctx.call(requestCreate, {
          to: owner,
          question: QuestionName.parse("reqtest.approve"),
          input: { kind: "text", title: `Approve ${data.label}?` },
        });
        expect(res.status).toBe("open");
        createdIds.push(res.id);
      });
    }),
  );
  await host.serve();
  hosts.push(host);

  const emitted = await host.emit(Trigger, { label: "release-1" });
  await eventually(() => createdIds.length === 1);
  const id = createdIds[0]!;

  // request.find locates it by cause + question, request.open and request.list include it.
  const found = await host.call(requestFind, {
    cause: emitted.id,
    question: QuestionName.parse("reqtest.approve"),
  });
  expect(found.id).toBe(id);

  const openList = await host.call(requestOpen, {});
  expect(openList.requests.some((r) => "id" in r && r.id === id)).toBe(true);

  const listed = await host.call(requestList, { status: "open" });
  expect(listed.items.some((r) => r.id === id)).toBe(true);

  const ownerClient = await connectAsOwner(home.path);
  try {
    // Answering settles the open request cleanly.
    const answered = await ownerClient.call(requestAnswer, { id, answer: { text: "approved" } });
    expect(answered).toEqual({ id, accepted: true });

    const entity = await host.call(requestGet, { id });
    expect(entity.status).toBe("answered");
    expect(entity.answer).toEqual({ text: "approved" });

    // Direct non-blocking create + cancel.
    const second = await host.call(requestCreate, {
      to: owner,
      question: QuestionName.parse("reqtest.note"),
      input: { kind: "text", title: "Notes?" },
    });
    expect(second.status).toBe("open");
    await ownerClient.call(requestCancel, { id: second.id, reason: "no longer needed" });
    const cancelled = await host.call(requestGet, { id: second.id });
    expect(cancelled.status).toBe("cancelled");
  } finally {
    await ownerClient.close();
  }
});

test("request actions enforce compact defaults, newest-first pagination, and reject check key", async () => {
  expect(requests().summary).toBe("Human and agent questions, forms, and approvals");
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(requests());
  await host.serve();
  hosts.push(host);

  // Reject non-serializable check key on request.create / request.ask
  expect(
    requestCreate.input.safeParse({
      to: owner,
      question: QuestionName.parse("q.check"),
      input: { kind: "text", title: "Hello?" },
      check: z.string(),
    }).success,
  ).toBe(false);

  const r1 = await host.call(requestCreate, {
    to: owner,
    question: QuestionName.parse("q.one"),
    input: {
      kind: "choice",
      title: "Pick a branch",
      options: [
        { id: "main" as never, label: "Main", flavor: "plain" },
        { id: "dev" as never, label: "Dev", flavor: "allow_once" },
      ],
    },
  });
  const r2 = await host.call(requestCreate, {
    to: owner,
    question: QuestionName.parse("q.two"),
    input: { kind: "text", title: "Release note?" },
  });
  const r3 = await host.call(requestCreate, {
    to: owner,
    question: QuestionName.parse("q.three"),
    input: { kind: "text", title: "Third?" },
  });

  // Answer r1 so it leaves default status: "open"
  const ownerClient = await connectAsOwner(home.path);
  try {
    await ownerClient.call(requestAnswer, { id: r1.id, answer: { ids: ["main" as never] } });

    // request.list defaults to open, newest first
    const openDefault = await host.call(requestList, {});
    expect(openDefault.items.map((i) => i.id)).toEqual([r3.id, r2.id]);

    // allStatuses includes answered, newest first, with cursor pagination
    const page1 = await host.call(requestList, { allStatuses: true, limit: 2 });
    expect(page1.items.map((i) => i.id)).toEqual([r3.id, r2.id]);
    expect(page1.hasMore).toBe(true);
    const page2 = await host.call(requestList, { allStatuses: true, limit: 2, cursor: page1.nextCursor });
    expect(page2.items.map((i) => i.id)).toEqual([r1.id]);
    expect(page2.hasMore).toBeUndefined();

    // status + allStatuses conflict rejected
    await expect(host.call(requestList, { status: "open", allStatuses: true })).rejects.toThrow(/allStatuses/);

    // request.open omits input by default, returns compact input with includeInput: true
    const openCompact = await host.call(requestOpen, { limit: 1 });
    expect(openCompact.requests).toHaveLength(1);
    expect(openCompact.requests[0]).toMatchObject({ id: r3.id, title: "Third?", kind: "text" });
    expect(openCompact.requests[0]?.input).toBeUndefined();
    expect(openCompact.hasMore).toBe(true);

    const openPage2 = await host.call(requestOpen, { limit: 1, cursor: openCompact.nextCursor, includeInput: false });
    expect(openPage2.requests.map((r) => r.id)).toEqual([r2.id]);
    expect(openPage2.hasMore).toBeUndefined();

    // request.get omits description when equal to input.title, omits allowOther:false and flavor:"plain"
    const gotSummary = await host.call(requestGet, { id: r1.id });
    expect(gotSummary.description).toBeUndefined();
    expect(gotSummary.input.kind === "choice" && "allowOther" in gotSummary.input).toBe(false);
    expect(gotSummary.input.kind === "choice" && gotSummary.input.options[0]?.flavor).toBeUndefined();
    expect(gotSummary.input.kind === "choice" && gotSummary.input.options[1]?.flavor).toBe("allow_once");

    const gotFull = await host.call(requestGet, { id: r1.id, detail: "full" });
    expect(gotFull.description).toBe("Pick a branch");
    expect(gotFull.input.kind === "choice" && gotFull.input.allowOther).toBe(false);
    expect(gotFull.input.kind === "choice" && gotFull.input.options[0]?.flavor).toBe("plain");
  } finally {
    await ownerClient.close();
  }
});
