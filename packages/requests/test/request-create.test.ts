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
