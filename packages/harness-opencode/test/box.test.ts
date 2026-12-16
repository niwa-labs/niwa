import { expect, mock, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { promptFromText, resolvePosture, sessionId, Unsupported } from "@niwa-labs/harness";
import { admit, onSpawn, realPlace, resolveProfile, sandbox } from "@niwa-labs/sandbox";
import { tempDir, unconfined } from "@niwa-labs/testing";

import { OPENCODE_API_HOSTS, opencode, opencodeConfinement, opencodeKind } from "../src/index.ts";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-opencode-acp.ts", import.meta.url));

test("the profile grants the external opencode binary and XDG directories without an embedded runtime or listener", () => {
  const root = join(process.cwd(), "test-xdg-profile");
  const home = join(root, "home");
  const data = join(root, "custom-data", "opencode");
  const cli = FAKE_ACP;
  const binding = opencode({
    home: data,
    control: {
      binary: cli,
      env: { XDG_CONFIG_HOME: "", XDG_STATE_HOME: join(root, "custom-state"), OPENCODE_CONFIG_DIR: root },
    },
  });
  const profile = resolveProfile(binding.profile!, binding.instance.id, {
    home,
    env: {
      XDG_DATA_HOME: join(root, "unused-data"),
      XDG_CONFIG_HOME: join(root, "unused-config"),
      XDG_STATE_HOME: join(root, "unused-state"),
      XDG_CACHE_HOME: join(root, "machine-cache"),
    },
  });
  expect(profile.write).toEqual([
    data,
    join(home, ".config", "opencode"),
    join(root, "custom-state", "opencode"),
    join(root, "machine-cache", "opencode"),
  ]);
  expect(profile.read).toContain(cli);
  expect(profile.read.some((entry) => entry.includes("opencode-runtime"))).toBe(false);
  expect(profile.net).toEqual([...OPENCODE_API_HOSTS]);
  expect(profile.listen).toBeUndefined();

  const locked = opencode({ home: data, control: { binary: cli }, boxProfile: { net: [] } });
  expect(resolveProfile(locked.profile!, locked.instance.id, { home, env: {} }).net).toEqual([]);
});

test("opencodeConfinement declares inner: none and refuses inner-only harness sandbox requests", () => {
  expect(opencodeConfinement.inner).toBe("none");
  expect(
    resolvePosture(opencodeConfinement, {
      mode: "auto",
      confinement: {
        boxed: true,
        adapter: "srt",
        mechanism: "seatbelt",
        nesting: "forbidden",
        readMode: "deny-list",
        write: [],
        net: "none",
        scratch: "/tmp",
      },
      home: "/tmp/opencode",
    }),
  ).toMatchObject({ inner: "none", enforcedBy: { reach: "box", approval: "harness" } });
  expect(
    resolvePosture(opencodeConfinement, {
      mode: "auto",
      confinement: { boxed: false, inner: "required" },
      home: "/tmp/opencode",
    }),
  ).toMatchObject({ refuse: expect.stringContaining("no OS sandbox") });
});

test("boxed starts and cold resumes require writable OpenCode state before spawning", async () => {
  const binding = opencode({ home: "/missing-opencode-state/opencode", control: { binary: "/missing-opencode" } });
  const control = binding.control!;
  const onLaunch = mock(() => {});
  const available = mock(async () => false);
  const box = { sandbox: { ...unconfined(), available }, spec: { cwd: process.cwd() } };
  const stop = onSpawn((event) => {
    if (event.harness === binding.instance.id) onLaunch();
  });

  try {
    expect(opencodeKind.profile.status).toBe("admitted");
    const id = sessionId(binding.instance.id, "ses_existing");
    for (const ability of ["start", "resume"] as const) {
      const tried =
        ability === "start" ? control.start({ prompt: promptFromText(""), box }) : control.resume(id, { box });
      await expect(tried).rejects.toBeInstanceOf(Unsupported);
      await expect(tried).rejects.toThrow(/lacks writable OpenCode paths/);
    }
    expect(available).not.toHaveBeenCalled();
    expect(onLaunch).not.toHaveBeenCalled();
  } finally {
    stop();
    await control.dispose?.();
  }
});

test("boxed start and cold resume spawn `opencode acp --cwd <work>` with pinned XDG and TMPDIR env", async () => {
  const root = await tempDir("opencode-acp-box");
  const work = join(root, "work");
  const tmp = join(root, "tmp");
  const home = join(root, "data", "opencode");
  const stateFile = join(tmp, "state.json");
  const env = {
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    FAKE_STATE_FILE: stateFile,
  };
  const binding = opencode({
    home,
    control: { binary: FAKE_ACP, env, callTimeoutMs: 5_000, stopGraceMs: 300 },
  });
  const control = binding.control!;
  const standIn = unconfined();
  const launch = mock(standIn.launch);
  const adapter = { ...standIn, launch };
  const boxes = sandbox({ adapter });
  boxes.install(binding.instance.id, binding.profile!);

  try {
    await Promise.all([mkdir(work, { recursive: true }), mkdir(tmp, { recursive: true })]);
    const plan = boxes.plan({
      cwd: work,
      owner: binding.instance.id,
      defaults: { allow: [] },
      writes: [{ path: tmp, from: "temp" }],
      network: false,
    });
    const { spec } = admit(plan, adapter, () => undefined, { env: { TMPDIR: tmp } });
    const box = { sandbox: adapter, spec };

    // Attempting to point XDG_CACHE_HOME outside the box's writable roots fails before launch
    await expect(
      control.start({ cwd: work, prompt: promptFromText(""), box, env: { XDG_CACHE_HOME: join(root, "other") } }),
    ).rejects.toThrow(/lacks writable OpenCode paths/);
    expect(launch).not.toHaveBeenCalled();

    const { session } = await control.start({
      cwd: work,
      prompt: promptFromText(""),
      box,
      mode: "auto",
      model: "openai/gpt-5",
      effort: "high",
    });
    expect(await control.state(session)).toBe("idle");
    await control.close?.(session);

    await control.resume(session, { cwd: work, box, mode: "full" });
    expect(await control.state(session)).toBe("idle");
    await control.close?.(session);

    expect(launch).toHaveBeenCalledTimes(2);
    for (const [actualSpec, argv] of launch.mock.calls) {
      expect(actualSpec.listen).toBeUndefined();
      expect(actualSpec.env).toMatchObject({
        ...env,
        TMPDIR: tmp,
        XDG_DATA_HOME: join(root, "data"),
      });
      expect(argv).toEqual([FAKE_ACP, "acp", "--cwd", realPlace(work)]);
    }
  } finally {
    await control.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
