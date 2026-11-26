// The host program of the ask-receipt test: a question cut off by a restart, answered by a
// session process that outlived the host.
//
// The fake control side starts a session and never answers an ask: the turn is still running when
// the host is killed. It reads receipts from `receipts/<key>.json` in the home, as the Claude Code
// adapter keeps them, and nothing else: text the test writes elsewhere is not an answer.
//
// The plugin of the test asks the session once per Start record and records what it got.
//
// The home comes from argv[2]. The test imports this file for the names it needs, so the host only
// starts when the file is run directly.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { record } from "@niwa-labs/core";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { AskAnswer, AskReceipt, DeliveryReceipt, Harness, LifeEvent, SessionControl, SessionId, SessionState } from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { counter, createNiwa, openBoxes } from "@niwa-labs/testing";

import { sessionAsk, sessionStart, sessions } from "../../src/index.ts";

export const HARNESS = "fake-harness";
export const Start = record("ask-receipt.start", z.object({ n: z.number() }), { open: true });
export const Answered = record("ask-receipt.answered", z.object({ value: z.unknown() }));

/** Where the receipt under one key is read from. */
export function receiptFile(home: string, key: string): string {
  return join(home, "receipts", `${encodeURIComponent(key)}.json`);
}

class ReceiptControl implements SessionControl {
  constructor(private readonly home: string) {}

  async start(): Promise<{ session: SessionId }> {
    return { session: sessionId(harnessId(HARNESS), "session-1") };
  }

  async resume(): Promise<void> {}

  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(): Promise<AskAnswer<T>> {
    counter(this.home, "ask").hit();
    // The turn runs on in a process the host does not see end.
    return await new Promise<AskAnswer<T>>(() => {});
  }

  async askReceipt(id: SessionId, key: string): Promise<AskReceipt | undefined> {
    try {
      const kept = JSON.parse(readFileSync(receiptFile(this.home, key), "utf8")) as { session: string; stopReason: string; value: unknown };
      if (kept.session !== id.native) return undefined;
      return { stopReason: kept.stopReason, value: kept.value, at: 0 as never };
    } catch {
      return undefined;
    }
  }

  async *life(): AsyncIterable<LifeEvent> {}

  async state(): Promise<SessionState> {
    return "running";
  }
}

if (import.meta.main) {
  const home = process.argv[2];
  if (!home) {
    console.error("usage: bun ask-receipt-host.ts <home>");
    process.exit(2);
  }
  const instance: Harness = {
    id: harnessId(HARNESS),
    kind: harnessKind("fake-kind"),
    machine: machineId("machine-1"),
    home: join(home, "fake-home"),
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: false,
        ask: true,
        structuredOutput: true,
        launch: { model: false, effort: [], modes: [] },
        tools: { niwaOnly: false, allow: false },
      },
    },
  };
  const niwa = createNiwa({ home });
  niwa.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance, control: new ReceiptControl(home) }] }));
  niwa.use(plugin("ask-receipt", (api) => {
    api.declare(Start);
    api.declare(Answered);
    api.on(Start, async (_data, step) => {
      const { session } = await step(sessionStart, { harness: HARNESS, prompt: "" });
      const { value } = await step(sessionAsk, {
        session,
        prompt: "the question",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      });
      await step.emit(Answered, { value });
    });
  }));
  await niwa.serve();
  process.on("SIGTERM", () => {
    void niwa.close().then(() => process.exit(0));
  });
}
