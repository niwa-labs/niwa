import { expect, test } from "bun:test";
import { z } from "zod";

import {
  action,
  actionRef,
  allow,
  allowWildcard,
  ask,
  askWildcard,
  boundaryOf,
  entryBoundary,
  grant,
  intersect,
  isVerifiedChannel,
  isVerifiedPrincipal,
  match,
  principalOf,
  specsOf,
} from "../src/index.ts";
import type { VerifiedChannel, VerifiedPrincipal } from "../src/index.ts";
import { read, ping } from "./typed-rules-types.ts";

test("allow and ask write a rule from a typed reference, with its target when it has one", () => {
  expect(allow(read, "work")).toBe("notes.read@work");
  expect(allow(read)).toBe("notes.read");
  expect(ask(read, "home")).toEqual({ do: "notes.read@home", ask: true });
  expect(ask(ping)).toEqual({ do: "notes.ping", ask: true });
});

test("a target is one place: a pattern needs allowWildcard", () => {
  const open = actionRef("notes.open", {
    description: "Open.",
    input: z.object({ path: z.string() }),
    output: z.object({}),
    target: (input) => input.path,
  });
  expect(() => allow(open, "team/*")).toThrow(/not the target of a call/);
  expect(() => allow(open, "a b")).toThrow(/not the target of a call/);
  expect(allowWildcard("notes.open@team/*")).toBe("notes.open@team/*");
  expect(askWildcard("notes.*")).toEqual({ do: "notes.*", ask: true });
  expect(() => allowWildcard("not a mask@@")).toThrow();
});

test("a reference keeps its target in the action built from it", () => {
  const built = action(read, { recovery: "repeat", effect: "read", run: () => ({ text: "" }) });
  expect(built.target?.({ area: "home", id: "a" })).toBe("home");
  expect(() =>
    (action as (ref: unknown, spec: unknown) => unknown)(read, { recovery: "repeat", effect: "read", target: () => "work", run: () => ({ text: "" }) }),
  ).toThrow(/already defines target/);
  // The same function is not another one.
  expect(() => action(read, { recovery: "repeat", effect: "read", ...({ target: read.target } as object), run: () => ({ text: "" }) })).not.toThrow();
});

test("an untargeted reference may still be given a target by its action", () => {
  const built = action(ping, { recovery: "repeat", effect: "read", target: () => "x", run: () => ({ ok: true }) });
  expect(built.target?.({})).toBe("x");
});

test("intersect keeps what both grants allow, with @target and ask of either", () => {
  const standing = grant(["notes.*"]);
  const live = grant([allow(read, "work"), ask(read, "home"), "other.thing"]);
  const both = intersect(standing, live);
  expect(specsOf(both)).toHaveLength(2);
  expect(specsOf(both)).toContainEqual({ do: "call:notes.read@home", ask: true });
  expect(specsOf(both)).toContain("call:notes.read@work");
  expect(match(both, "call", "notes.read", "work")?.ask).toBe(false);
  expect(match(both, "call", "notes.read", "home")?.ask).toBe(true);
  expect(match(both, "call", "notes.read", "office")).toBeUndefined();
  expect(match(both, "call", "other.thing")).toBeUndefined();
});

test("intersect lets a longer rule decide in each grant", () => {
  const a = grant(["x.y"]);
  const b = grant([{ do: "x.*", ask: true }, "x.y"]);
  expect(specsOf(intersect(a, b))).toEqual(["call:x.y"]);
  expect(specsOf(intersect(grant([{ do: "x.*", ask: true }, "x.y"]), grant(["x.*"])))).toContainEqual("call:x.y");
  expect(specsOf(intersect(grant(["a.b@w"]), grant(["a.b@h"])))).toEqual([]);
});

test("a mask never grants an irreversible action through an intersection", () => {
  const irreversible = (name: string): boolean => name === "danger.go";
  expect(specsOf(intersect(grant(["danger.*"]), grant(["danger.go"]), { irreversible }))).toEqual([]);
  expect(specsOf(intersect(grant(["danger.go"]), grant(["danger.go"]), { irreversible }))).toEqual(["call:danger.go"]);
});

test("an entry boundary is the only way to a verified principal or channel", () => {
  const boundary = entryBoundary("socket");
  const principal: VerifiedPrincipal = boundary.principal("session", "s1");
  const channel: VerifiedChannel = boundary.channel({ kind: "session", harness: "claude", id: "abc" });

  expect(isVerifiedPrincipal(principal)).toBe(true);
  expect(isVerifiedChannel(channel)).toBe(true);
  expect(boundaryOf(principal)).toBe("socket");
  expect(boundaryOf(channel)).toBe("socket");
  expect([principal.kind, String(principal.id)]).toEqual(["session", "s1"]);
  expect(Object.isFrozen(principal)).toBe(true);

  // A cast makes the type, not the fact.
  const forged = { kind: "owner", id: "owner" } as unknown as VerifiedPrincipal;
  expect(isVerifiedPrincipal(forged)).toBe(false);
  expect(isVerifiedPrincipal({ ...principal })).toBe(false);
  expect(isVerifiedPrincipal(principalOf("session", "s1"))).toBe(false);
  expect(() => boundaryOf(forged)).toThrow();
  // A principal is not a channel, and a channel is not a principal.
  expect(isVerifiedChannel(principal)).toBe(false);
  expect(isVerifiedPrincipal(channel)).toBe(false);

  expect(() => boundary.principal("nobody" as never, "x")).toThrow();
  expect(() => boundary.principal("session", "")).toThrow();
  expect(() => boundary.channel({ kind: "nothing" })).toThrow();
  expect(() => entryBoundary(" ")).toThrow();
});
