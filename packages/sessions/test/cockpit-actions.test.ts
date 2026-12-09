// The cockpit module shares canonical pure browser-safe action contracts without duplicating schemas.

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ReadAnswerSchema, readInput } from "@niwa-labs/history/records";
import { unreadable, unsendable } from "@niwa-labs/testing";

import { sessionEnd, sessionGet, sessionList, sessionRead } from "../src/index.ts";
import {
  SessionRefInput,
  sessionEnd as contractEnd,
  sessionGet as contractGet,
  sessionList as contractList,
  sessionRead as contractRead,
} from "../src/contracts.ts";

test("the cockpit shares the exact canonical session action contracts", () => {
  expect(contractList).toBe(sessionList);
  expect(contractGet).toBe(sessionGet);
  expect(contractRead).toBe(sessionRead);
  expect(contractEnd).toBe(sessionEnd);
});

test("browser-safe session.read matches the history reading contract", () => {
  expect(unsendable(contractRead.input, readInput(SessionRefInput))).toEqual([]);
  expect(unreadable(contractRead.output, ReadAnswerSchema)).toEqual([]);
});

test("sessions cockpit bundles for browser without node: or bun: leaks", async () => {
  const entry = fileURLToPath(new URL("../src/cockpit/index.tsx", import.meta.url));
  const res = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    external: ["react", "react-dom", "react/jsx-runtime", "@tanstack/react-query", "@niwa-labs/cockpit-sdk", "@niwa-labs/ui-kit"],
    metafile: true,
  });
  expect(res.success).toBe(true);
  const text = await res.outputs[0]!.text();
  const metaImports = Object.values(res.metafile!.outputs).flatMap((o) => o.imports.map((i) => i.path));
  expect(metaImports.filter((p) => /^(node|bun):/.test(p))).toEqual([]);
  expect([...text.matchAll(/import\s*[^;]*from\s*["'](node|bun):[^"']+["']|require\(["'](node|bun):[^"']+["']\)/g)]).toEqual([]);
});
