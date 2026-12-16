// Live opt-in smoke tests against a real `opencode acp` CLI binary (skipped unless NIWA_LIVE=1).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { harnessId, promptFromText } from "@niwa-labs/harness";
import { live, tempDir } from "@niwa-labs/testing";

import { opencodeControl } from "../../src/control.ts";
import type { OpenCodeSessionControl } from "../../src/control.ts";

const BINARY = process.env["NIWA_OPENCODE_BINARY"] ?? process.env["OPENCODE_BIN"] ?? Bun.which("opencode") ?? undefined;
const HARNESS = harnessId("opencode-live");
const RUNS = live && BINARY !== undefined;

let root = "";
let home = "";
let work = "";
const controls: OpenCodeSessionControl[] = [];

beforeAll(async () => {
  if (!RUNS) return;
  root = await tempDir("opencode-live");
  home = join(root, "opencode");
  work = join(root, "work");
  await mkdir(home, { recursive: true });
  await mkdir(work, { recursive: true });
});

afterAll(async () => {
  for (const control of controls.splice(0)) await control.dispose();
  if (root !== "") await rm(root, { recursive: true, force: true });
});

test.skipIf(!RUNS)(
  "real opencode acp completes initialize, session/new, session/resume, and session/close",
  async () => {
    const side = opencodeControl({
      harness: HARNESS,
      binary: BINARY,
      home,
      env: {
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_CACHE_HOME: join(root, "cache"),
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      },
    });
    controls.push(side);
    const { session } = await side.start({ cwd: work, prompt: promptFromText("") });
    expect(session.native).toBeTruthy();
    expect(await side.state(session)).toBe("idle");
    const models = await side.listModels!();
    expect(models.length).toBeGreaterThan(0);
    await side.close(session);
    expect(await side.state(session)).toBe("unknown");

    await side.resume(session, { cwd: work });
    expect(await side.state(session)).toBe("idle");
    await side.close(session);
  },
  30_000,
);
