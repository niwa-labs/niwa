import { expect, test } from "bun:test";

import { createNiwa } from "@niwa-labs/host";
import { offerKey, plugin } from "@niwa-labs/plugin";
import { tempHome } from "@niwa-labs/testing";

test("a required offer to a reader that is not installed is refused at start", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  const orphan = offerKey<string>("orphan.point", "nobody");
  niwa.use(plugin("offers", (api) => api.offer(orphan, "lost")));
  try {
    await expect(niwa.serve()).rejects.toThrow(/nobody/);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("an optional offer to a reader that is not installed allows the host to serve cleanly", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  const optional = offerKey<string>("optional.point", "surface", { optional: true });
  niwa.use(plugin("offers", (api) => api.offer(optional, "graceful")));
  try {
    await niwa.serve();
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
