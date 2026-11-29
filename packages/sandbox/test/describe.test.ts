import { expect, test } from "bun:test";

import { sandbox } from "../src/index.ts";

test("SandboxHost.describe() lists sorted built-in, host, and overridden profiles with sensitive and use metadata", () => {
  const host = sandbox({
    adapter: "nono",
    profiles: {
      "team-dev": { use: ["git", "node"], read: ["/opt/team"] },
      // Override of a sensitive built-in cannot clear `sensitive`.
      "git-auth": (_ctx, base) => ({ ...base, sensitive: false }),
    },
  });

  const list = host.describe();
  const names = list.map((entry) => entry.name);
  expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));

  const team = list.find((entry) => entry.name === "team-dev");
  expect(team).toEqual({ name: "team-dev", source: "host", sensitive: false, use: ["git", "node"] });

  const gitAuth = list.find((entry) => entry.name === "git-auth");
  expect(gitAuth).toMatchObject({ name: "git-auth", source: "host-override", sensitive: true });

  const install = list.find((entry) => entry.name === "install");
  expect(install?.source).toBe("built-in");
  expect(install?.sensitive).toBe(false);
  expect(install?.use.length).toBeGreaterThan(0);

  // Returned arrays are defensive copies.
  (team!.use as string[]).push("mutated");
  expect(host.describe().find((entry) => entry.name === "team-dev")?.use).toEqual(["git", "node"]);
});
