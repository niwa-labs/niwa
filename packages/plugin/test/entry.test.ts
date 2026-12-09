// The package entry: the authoring functions, the offer points, and the caller binding.

import { expect, test } from "bun:test";

import { BUILTIN_WORKFLOW, SIGNAL_HANDLER, TIMER_OFFER, bindingOf, offerKey, plugin, pluginName, pluginVersion, withoutHandler } from "../src/index.ts";

test("plugin names are lowercase words joined by dashes and grouped by a slash", () => {
  expect(pluginName("night-digest")).toBe("night-digest");
  expect(pluginName("rin/memory")).toBe("rin/memory");
  expect(() => pluginName("Night")).toThrow();
  expect(() => pluginName("a//b")).toThrow();
});

test("a plugin version is a non-empty string", () => {
  expect(pluginVersion("r3")).toBe("r3");
  expect(() => pluginVersion("")).toThrow();
});

test("an offer key names its point and the plugin that reads it", () => {
  expect(offerKey("x.y", "reader")).toEqual({ kind: "offer", name: "x.y", reader: "reader" });
  expect(() => offerKey("", "reader")).toThrow();
  expect(BUILTIN_WORKFLOW.reader).toBe("workflow");
  expect(TIMER_OFFER.reader).toBe("timers");
  expect(SIGNAL_HANDLER).toEqual({ kind: "offer", name: "signal.handler", reader: "host" });
});

test("the default binding makes a client speak as itself and the owner as the owner", () => {
  const bind = bindingOf();
  expect(bind({ kind: "host" } as never)).toBeUndefined();
  expect(bind({ kind: "client", id: "c1" } as never)).toEqual({ kind: "client", id: "c1" });
  expect(bind({ kind: "client", id: "c1", principal: { kind: "owner" } } as never)).toEqual({ kind: "owner" });
  const custom = () => undefined;
  expect(bindingOf({ bind: custom })).toBe(custom);
});

test("plugin defaults version to 1 when omitted and accepts explicit version metadata", () => {
  const implicit = plugin("default-ver", () => undefined);
  expect(String(implicit.version)).toBe("1");
  const explicit = plugin("explicit-ver", () => undefined, { version: "2.0" });
  expect(String(explicit.version)).toBe("2.0");
  expect(withoutHandler(explicit, "a").version).toBe(explicit.version);
});
