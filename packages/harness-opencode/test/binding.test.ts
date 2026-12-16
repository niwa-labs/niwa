import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { discover, harnessId, harnessKind, promptFromText, sessionId } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { opencode, opencodeKind } from "../src/index.ts";
import type { OpenCodeSessionControl } from "../src/index.ts";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-opencode-acp.ts", import.meta.url));
const prompt = promptFromText("");
let root = "";

beforeEach(async () => {
  root = await tempDir("opencode-binding");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Wrapper executable that logs its process group and forwards into fake-opencode-acp.ts. */
async function fakeBinary(name: string, logFile: string): Promise<string> {
  const binary = join(root, name);
  await writeFile(
    binary,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const group = Bun.spawnSync(["/bin/ps", "-p", String(process.pid), "-o", "pgid="]);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  pid: process.pid, group: Number(group.stdout.toString().trim())
}) + "\\n");
await import(${JSON.stringify(FAKE_ACP)});
`,
    { mode: 0o755 },
  );
  return binary;
}

function storedSession(path: string, native: string): void {
  const database = new Database(path);
  try {
    database.run(
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)",
    );
    database.run("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT)");
    database.query("INSERT INTO session_v2 VALUES (?, NULL, ?, NULL, 1, 1)").run(native, root);
  } finally {
    database.close();
  }
}

test("discovery finds opencode (v1.x and v2.x) using XDG_DATA_HOME and OPENCODE_BIN", async () => {
  const data = join(root, "xdg-data");
  const home = join(data, "opencode");
  const fallbackHome = join(root, ".local", "share", "opencode");
  const override = join(root, "opencode-custom");
  await mkdir(home, { recursive: true });
  await mkdir(fallbackHome, { recursive: true });
  await writeFile(join(root, "opencode"), "#!/bin/sh\necho 1.19.6\n", { mode: 0o755 });
  await writeFile(override, "#!/bin/sh\necho opencode v2.3.2\n", { mode: 0o755 });
  const env = { HOME: root, PATH: root, XDG_DATA_HOME: data };

  const found = await discover([opencodeKind], env);
  expect(found.missing).toEqual([]);
  expect(found.proposals).toEqual([
    {
      kind: harnessKind("opencode"),
      binary: { path: join(root, "opencode"), version: "1.19.6" },
      home,
    },
  ]);

  const selected = await discover([opencodeKind], { ...env, OPENCODE_BIN: override });
  expect(selected.missing).toEqual([]);
  expect(selected.proposals).toEqual([
    {
      kind: harnessKind("opencode"),
      binary: { path: override, version: "opencode v2.3.2" },
      home,
    },
  ]);

  const fallback = await discover([opencodeKind], { ...env, XDG_DATA_HOME: "", OPENCODE_BIN: override });
  expect(fallback.proposals[0]?.home).toBe(fallbackHome);
});

test("a binding uses the detected executable for ACP control, grants it in profile, and reaps process groups", async () => {
  const pgLog = join(root, "process-groups.log");
  const binary = await fakeBinary("detected-opencode", pgLog);
  const home = join(root, "opencode");
  await mkdir(home, { recursive: true });
  const binding = opencode({
    binary: { path: binary, version: "1.19.6" },
    home,
    control: { stopGraceMs: 300 },
  });
  const profile = binding.profile;
  expect(typeof profile).toBe("function");
  if (typeof profile !== "function" || binding.reading === undefined) throw new Error("incomplete binding");
  expect(profile({ home: homedir(), env: {}, bin: (name) => [name] }).read).toContain(binary);

  const control = binding.control as OpenCodeSessionControl;
  try {
    const { session } = await control.start({ cwd: root, prompt });
    await control.close(session);
    storedSession(join(home, "opencode.db"), session.native);
    expect((await binding.reading.coverage(session)).status).toBe("empty");

    const processes = (await readFile(pgLog, "utf8")).trim().split("\n");
    expect(processes).toHaveLength(1);
    for (const line of processes) {
      const { pid, group } = JSON.parse(line) as { pid: number; group: number };
      expect(group).toBe(pid);
      expect(() => process.kill(pid, 0)).toThrow();
    }
  } finally {
    await control.dispose();
  }
});

test("an explicit executable and database override are shared, and a session cannot change the database", async () => {
  const pgLog = join(root, "process-groups-explicit.log");
  const binary = await fakeBinary("configured-opencode", pgLog);
  const home = join(root, "explicit", "opencode");
  const db = join("custom-store", "sessions.db");
  await mkdir(join(home, "custom-store"), { recursive: true });
  const binding = opencode({
    home,
    binary: { path: join(root, "unusable-discovered-binary"), version: "1.19.6" },
    control: {
      binary: relative(process.cwd(), binary),
      env: { XDG_DATA_HOME: join(root, "other"), OPENCODE_DB: db },
      stopGraceMs: 300,
    },
  });
  const control = binding.control as OpenCodeSessionControl;
  try {
    const { session } = await control.start({ prompt, cwd: root, env: { OPENCODE_DB: db } });
    await expect(control.resume(session, { env: { OPENCODE_DISABLE_CHANNEL_DB: "1" } })).rejects.toThrow(
      /OPENCODE_DISABLE_CHANNEL_DB.*control\.env/,
    );
    expect(await control.state(session)).toBe("idle");
    await control.close(session);
    storedSession(join(home, db), session.native);
    expect((await binding.reading?.coverage(session))?.status).toBe("empty");
    await expect(control.start({ prompt, env: { OPENCODE_DB: "different.db" } })).rejects.toThrow(
      /installation.*control\.env/,
    );
    await expect(control.resume(session, { env: { OPENCODE_DB: ":memory:" } })).rejects.toThrow(
      /:memory:.*file-backed/,
    );
  } finally {
    await control.dispose();
  }
});

test("binding takes XDG_DATA_HOME from the installation environment and falls back for empty values", () => {
  expect(opencode({ control: { env: { XDG_DATA_HOME: root } } }).instance.home).toBe(join(root, "opencode"));
  expect(opencode({ control: { env: { XDG_DATA_HOME: "" } } }).instance.home).toBe(
    resolve(homedir(), ".local", "share", "opencode"),
  );
  expect(opencode({ control: { env: { XDG_DATA_HOME: "", HOME: root } } }).instance.home).toBe(
    join(root, ".local", "share", "opencode"),
  );
  const before = process.env["XDG_DATA_HOME"];
  try {
    process.env["XDG_DATA_HOME"] = root;
    expect(opencode().instance.home).toBe(join(root, "opencode"));
  } finally {
    if (before === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = before;
  }
});

test("binding refuses an invalid home or an in-memory database before spawning", () => {
  expect(() => opencode({ home: join(root, "wrong") })).toThrow(/must end in \/opencode/);
  expect(() => opencode({ control: { env: { OPENCODE_DB: ":memory:" } } })).toThrow(/:memory:.*file-backed/);
});

test("the database and sidecar paths stay inside the installation across symlinks", async () => {
  const home = join(root, "opencode");
  const outside = join(root, "outside");
  await mkdir(home);
  await mkdir(outside);
  await symlink(outside, join(home, "alias"));
  await symlink(join(outside, "missing-wal"), join(home, "sessions.db-wal"));

  expect(() => opencode({ home, control: { env: { OPENCODE_DB: join(home, "local", "sessions.db") } } })).not.toThrow();
  for (const db of [join(outside, "sessions.db"), "../outside/sessions.db", "alias/sessions.db", "sessions.db"]) {
    expect(() => opencode({ home, control: { env: { OPENCODE_DB: db } } })).toThrow(
      /SQLite sidecar files.*installation home/,
    );
  }
});

test("history rechecks the database and SQLite sidecars after binding", async () => {
  const home = join(root, "opencode");
  const outside = join(root, "outside.db");
  await mkdir(home);
  storedSession(outside, "ses_outside");
  const reading = opencode({ home }).reading;
  if (reading === undefined) throw new Error("OpenCode history is missing");
  const outsideSession = sessionId(harnessId("opencode"), "ses_outside");
  const path = join(home, "opencode.db");
  await symlink(outside, path);
  expect(await reading.coverage(outsideSession)).toMatchObject({ status: "unavailable" });
  await rm(path);

  storedSession(path, "ses_inside");
  const inside = sessionId(harnessId("opencode"), "ses_inside");
  expect(await reading.coverage(inside)).toMatchObject({ status: "empty" });
  await symlink(outside, `${path}-wal`);
  expect(await reading.coverage(inside)).toMatchObject({ status: "unavailable" });
});
