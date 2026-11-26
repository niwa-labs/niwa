// The host program of the workflow ask-receipt test: the workflow and sessions plugins over a fake
// harness whose asks never answer and whose receipts are files the test writes, as the Claude Code
// adapter keeps them in a process that outlives the host.
//
// The home comes from argv[2].

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { AskAnswer, AskReceipt, DeliveryReceipt, Harness, LifeEvent, SessionControl, SessionId, SessionState } from "@niwa-labs/harness";
import { sessions } from "@niwa-labs/sessions";
import { counter, createNiwa, openBoxes } from "@niwa-labs/testing";
import { workflow } from "@niwa-labs/workflow";

export const HARNESS = "fake-harness";

export function receiptFile(home: string, key: string): string {
  return join(home, "receipts", `${encodeURIComponent(key)}.json`);
}

class ReceiptControl implements SessionControl {
  constructor(private readonly home: string) {}
  async start(): Promise<{ session: SessionId }> {
    counter(this.home, "start").hit();
    return { session: sessionId(harnessId(HARNESS), "session-1") };
  }
  async resume(): Promise<void> {}
  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }
  async interrupt(): Promise<void> {}
  async ask<T>(): Promise<AskAnswer<T>> {
    counter(this.home, "ask").hit();
    return await new Promise<AskAnswer<T>>(() => {});
  }
  async askReceipt(id: SessionId, key: string): Promise<AskReceipt | undefined> {
    try {
      const kept = JSON.parse(readFileSync(receiptFile(this.home, key), "utf8")) as { stopReason: string; value: unknown };
      return id.native === "session-1" ? { stopReason: kept.stopReason, value: kept.value, at: 0 as never } : undefined;
    } catch {
      return undefined;
    }
  }
  async *life(): AsyncIterable<LifeEvent> {}
  async state(): Promise<SessionState> {
    return "unknown";
  }
}

if (import.meta.main) {
  const home = process.argv[2];
  if (!home) {
    console.error("usage: bun host.ts <home>");
    process.exit(2);
  }
  const instance: Harness = {
    id: harnessId(HARNESS),
    kind: harnessKind("fake-kind"),
    machine: machineId("machine-1"),
    home: join(home, "fake-home"),
    sides: {
      control: {
        start: true, resume: true, send: true, interrupt: false, ask: true, structuredOutput: true,
        launch: { model: false, effort: [], modes: [] },
        tools: { niwaOnly: false, allow: false },
      },
    },
  };
  const niwa = createNiwa({ home });
  niwa.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance, control: new ReceiptControl(home) }] }));
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  process.on("SIGTERM", () => {
    void niwa.close().then(() => process.exit(0));
  });
}
