import { expect, test } from "bun:test";

import { connect } from "@niwa-labs/client";
import { action, grant, principalOf } from "@niwa-labs/core";
import { createNiwa, plugin, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

import { viewerOf } from "../src/viewer.ts";

test("viewerOf paginates access.mine across multiple pages so grants >100 rules never lose permissions", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const names = Array.from({ length: 120 }, (_, i) => `bulk.act${String(i).padStart(3, "0")}`);
  host.use(
    plugin("bulk", (api) => {
      for (const name of names) {
        api.action(
          action(name, {
            description: `Action ${name}.`,
            input: z.object({}),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "read",
            run: () => ({ ok: true }),
          }),
        );
      }
    }),
  );
  await host.serve();
  const token = host.issueToken(principalOf("session", "many-rules"), {
    grant: grant(["access.mine", ...names]),
  });
  const api = await connect({ home: home.path, id: "many-rules", token });
  try {
    const viewer = await viewerOf(api, "fallback");
    expect(viewer.owner).toBe(false);
    expect(viewer.actions).toContain("bulk.act000");
    expect(viewer.actions).toContain("bulk.act119");
    expect(viewer.actions.filter((a) => a.startsWith("bulk.")).length).toBe(120);
  } finally {
    await api.close();
    await host.close();
    await home.cleanup();
  }
});
