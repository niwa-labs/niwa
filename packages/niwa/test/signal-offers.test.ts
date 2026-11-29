// End-to-end Host + Plugin + @niwa-labs/signal integration: plugins offer SIGNAL_HANDLER in any
// install order with zero MissingReader, and runtime binding executes both observe and bail.

import { expect, test } from "bun:test";
import { z } from "zod";

import { createNiwa } from "@niwa-labs/host";
import { SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import { bail, bindSignalOffers, continueSignal, createSignalBus, ephemeralSignal } from "@niwa-labs/signal";
import { tempHome } from "@niwa-labs/testing";

const ItemObserved = ephemeralSignal({
  name: "integration.item",
  mode: "observe",
  payload: z.object({ id: z.string(), tag: z.string() }),
});

const PolicyCheck = ephemeralSignal({
  name: "integration.policy",
  mode: "bail",
  payload: z.object({ action: z.string() }),
  result: z.object({ decision: z.enum(["allow", "deny"]), reason: z.string() }),
});

test("Host collects SIGNAL_HANDLER offers in any install order and runs observe + bail", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });

  const observed: string[] = [];
  const bus = createSignalBus();
  let unbind: (() => Promise<void>) | undefined;

  const consumer = plugin("signal-consumer", (api) => {
    api.service(() => {
      unbind = bindSignalOffers(bus, api.offers(SIGNAL_HANDLER));
      return async () => {
        await unbind?.();
      };
    });
  });

  const observerPlugin = plugin("plugin-observer", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: ItemObserved,
      id: "watch-urgent",
      match: { path: { tag: "urgent" } },
      run: (payload: { id: string; tag: string }) => {
        observed.push(payload.id);
      },
    });
  });

  const policyHigh = plugin("plugin-policy-high", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: PolicyCheck,
      id: "deny-rm",
      priority: 20,
      match: "delete|drop",
      key: "action",
      run: () => bail({ decision: "deny" as const, reason: "protected" }),
    });
  });

  const policyLow = plugin("plugin-policy-low", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: PolicyCheck,
      id: "allow-default",
      priority: 1,
      run: (payload: { action: string }) =>
        payload.action === "read" ? bail({ decision: "allow" as const, reason: "read-only" }) : continueSignal(),
    });
  });

  try {
    // Consumer installed BEFORE providers; Host still serves without MissingReader and binds all offers at service start.
    niwa.use(consumer, policyLow, observerPlugin, policyHigh);
    await niwa.serve();

    bus.observe(ItemObserved, { id: "i-1", tag: "normal" });
    bus.observe(ItemObserved, { id: "i-2", tag: "urgent" });
    await bus.drain();
    expect(observed).toEqual(["i-2"]);

    const denied = await bus.bail(PolicyCheck, { action: "delete" });
    expect(denied).toEqual({
      bailed: true,
      value: { decision: "deny", reason: "protected" },
      handlerId: "deny-rm",
      owner: "plugin-policy-high",
    });

    const allowed = await bus.bail(PolicyCheck, { action: "read" });
    expect(allowed).toEqual({
      bailed: true,
      value: { decision: "allow", reason: "read-only" },
      handlerId: "allow-default",
      owner: "plugin-policy-low",
    });

    const undecided = await bus.bail(PolicyCheck, { action: "write" });
    expect(undecided).toEqual({ bailed: false });
  } finally {
    await niwa.close();
    await bus.dispose();
    await home.cleanup();
  }
});
