// What an outer box tells the harness inside it.
//
// What it proves:
//   1. a box's confinement says who holds it, whether a sandbox may nest in it, how it reads, writes and reaches
//   2. Seatbelt (macOS) forbids nesting; Linux mechanisms do not
//   3. an adapter the module does not know is taken as the stricter one

import { expect, test } from "bun:test";

import { confinementOf } from "@niwa-labs/sandbox";

const allowList = { policy: { write: ["/w", "/tmp/t"], devices: [], read: { only: ["/w"] }, net: ["api.example.com"] } } as const;
const denyList = { policy: { write: ["/w"], devices: [], read: { except: ["/secret"] }, net: [] } } as const;

test("macOS boxes forbid nesting and name their mechanism", () => {
  expect(confinementOf({ name: "nono" }, allowList, "/tmp/t", "darwin")).toEqual({
    boxed: true, adapter: "nono", mechanism: "seatbelt", nesting: "forbidden", readMode: "allow-list",
    write: ["/w", "/tmp/t"], net: "hosts", scratch: "/tmp/t",
  });
  expect(confinementOf({ name: "srt" }, denyList, "/tmp/t", "darwin")).toMatchObject({
    mechanism: "seatbelt", nesting: "forbidden", readMode: "deny-list", net: "none",
  });
});

test("Linux boxes allow nesting; an unknown adapter is taken as srt", () => {
  expect(confinementOf({ name: "nono" }, allowList, "/t", "linux")).toMatchObject({ mechanism: "landlock", nesting: "possible" });
  expect(confinementOf({ name: "srt" }, denyList, "/t", "linux")).toMatchObject({ adapter: "srt", mechanism: "bwrap", nesting: "possible" });
  expect(confinementOf({ name: "boxlite" }, denyList, "/t", "darwin")).toMatchObject({ adapter: "srt", nesting: "forbidden" });
});

test("a wildcard host is an open network", () => {
  const open = { policy: { ...denyList.policy, net: ["*"] } };
  expect(confinementOf({ name: "srt" }, open, "/t", "linux")).toMatchObject({ net: "open" });
});
