// SIGNAL_HANDLER is read by the host ("host"), so plugins may offer signal handlers in any install
// order without triggering MissingReader when no separate signals plugin is installed.

import { expect, test } from "bun:test";

import { createNiwa } from "@niwa-labs/host";
import { SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import { tempHome } from "@niwa-labs/testing";

test("plugins offering SIGNAL_HANDLER serve cleanly in any order without MissingReader", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let runtimeOffers = 0;

  const reader = plugin("signal-reader", (api) => {
    api.service(() => {
      runtimeOffers = api.offers(SIGNAL_HANDLER).length;
      return () => undefined;
    });
  });

  const providerA = plugin("provider-a", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: { kind: "signal", durability: "ephemeral", name: "demo.obs", mode: "observe", onError: "drop-with-telemetry" },
      id: "a",
      run: () => undefined,
    });
  });

  const providerB = plugin("provider-b", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: { kind: "signal", durability: "ephemeral", name: "demo.bail", mode: "bail", onError: "fail-closed" },
      id: "b",
      priority: 5,
      run: () => ({ kind: "continue" }),
    });
  });

  try {
    // Install reader BETWEEN two providers to verify install-order independence at runtime.
    niwa.use(providerA, reader, providerB);
    await niwa.serve();
    expect(runtimeOffers).toBe(2);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
