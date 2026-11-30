import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { expect, test } from "bun:test";

import { signalProcessGroup, spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess, StoppableProcess } from "@niwa-labs/sandbox";
import { markProcessClosed } from "../src/process.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lineReader(child: AgentProcess): { next(): Promise<string> } {
  let buffer = "";
  const waiters: Array<() => void> = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (const wake of waiters.splice(0)) wake();
  });
  return {
    async next() {
      while (!buffer.includes("\n")) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      const at = buffer.indexOf("\n");
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      return line;
    },
  };
}

class FakeProcess extends EventEmitter implements StoppableProcess {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  onKill?: (signal?: NodeJS.Signals | number) => boolean;

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return this.onKill ? this.onKill(signal) : true;
  }
}

test("signalProcessGroup signals a detached process group including grandchildren", async () => {
  const child = await spawnAgent({
    harness: "t",
    program: "/bin/sh",
    args: ["-c", "sleep 60 & echo $!; wait"],
    detached: true,
  });
  const out = lineReader(child);
  const grandchild = Number(await out.next());
  try {
    expect(alive(grandchild)).toBe(true);
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(signalProcessGroup(child, "SIGKILL")).toBe(true);
    for (let i = 0; i < 100 && alive(grandchild); i++) await sleep(20);
    expect(alive(grandchild)).toBe(false);
    await closed;
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("signalProcessGroup falls back to child.kill when pid is absent or group does not exist", () => {
  const noPid = new FakeProcess(undefined);
  expect(signalProcessGroup(noPid, "SIGTERM")).toBe(true);
  expect(noPid.signals).toEqual(["SIGTERM"]);

  // An unused pid has no process group (ESRCH), so signalProcessGroup falls back to child.kill.
  const noGroup = new FakeProcess(999_999_999);
  expect(signalProcessGroup(noGroup, "SIGINT")).toBe(true);
  expect(noGroup.signals).toEqual(["SIGINT"]);

  const throwing = new FakeProcess(undefined);
  throwing.onKill = () => {
    throw new Error("ESRCH");
  };
  expect(signalProcessGroup(throwing, "SIGKILL")).toBe(false);
});

test("stopProcessGroup terminates a detached child and its grandchild gracefully on SIGTERM", async () => {
  const child = await spawnAgent({
    harness: "t",
    program: "/bin/sh",
    args: ["-c", "sleep 60 & echo $!; wait"],
    detached: true,
  });
  const out = lineReader(child);
  const grandchild = Number(await out.next());
  try {
    expect(alive(grandchild)).toBe(true);
    const started = Date.now();
    await stopProcessGroup(child, { graceMs: 3_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(20);
    expect(alive(grandchild)).toBe(false);
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("stopProcessGroup escalates to SIGKILL when the child ignores SIGTERM", async () => {
  const child = await spawnAgent({
    harness: "t",
    program: "/bin/sh",
    args: ["-c", "trap '' TERM; sleep 60 & echo $!; wait"],
    detached: true,
  });
  const out = lineReader(child);
  const grandchild = Number(await out.next());
  try {
    expect(alive(grandchild)).toBe(true);
    const started = Date.now();
    await stopProcessGroup(child, { graceMs: 80 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(elapsed).toBeLessThan(2_000);
    for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(20);
    expect(alive(grandchild)).toBe(false);
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("stopProcessGroup waits for stdio drain when child already exited before close fired", async () => {
  const child = new FakeProcess(undefined);
  child.exitCode = 1;
  let stderrCollected = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrCollected += chunk;
  });

  // Simulate buffered stderr still draining after the leader's exitCode is already populated.
  setTimeout(() => {
    child.stderr.write("fatal startup reason\n");
    child.stderr.end();
    child.stdout.end();
    child.emit("close", 1, null);
  }, 30);

  await stopProcessGroup(child, { graceMs: 1_000 });
  expect(stderrCollected).toBe("fatal startup reason\n");
  // Already exited: child.kill should not be called.
  expect(child.signals).toEqual([]);
});

test("stopProcessGroup reaps a stubborn grandchild holding stdout open after leader exited", async () => {
  const child = await spawnAgent({
    harness: "t",
    program: "/bin/sh",
    args: ["-c", "(trap '' TERM; sleep 60) & echo $!; exit 0"],
    detached: true,
  });
  const out = lineReader(child);
  const grandchild = Number(await out.next());
  try {
    // Wait for the leader to exit while the grandchild still holds stdout open.
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
    expect(child.exitCode).toBe(0);
    expect(alive(grandchild)).toBe(true);

    let closed = false;
    child.once("close", () => {
      closed = true;
    });

    await stopProcessGroup(child, { graceMs: 80 });
    expect(closed).toBe(true);
    for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(20);
    expect(alive(grandchild)).toBe(false);
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("stopProcessGroup returns immediately for a spawnAgent child that already closed", async () => {
  const child = await spawnAgent({
    harness: "t",
    program: "/bin/sh",
    args: ["-c", "exit 0"],
    detached: true,
  });
  await new Promise<void>((resolve) => child.once("close", () => resolve()));

  const started = Date.now();
  await stopProcessGroup(child, { graceMs: 5_000 });
  expect(Date.now() - started).toBeLessThan(100);
});

test("stopProcessGroup optionally closes stdin before SIGTERM and escalates on mock fallback", async () => {
  const child = new FakeProcess(undefined);
  let stdinEnded = false;
  child.stdin.on("finish", () => {
    stdinEnded = true;
  });
  child.onKill = (signal) => {
    if (signal === "SIGKILL") {
      child.signalCode = "SIGKILL";
      child.emit("close", null, "SIGKILL");
    }
    return true;
  };

  await stopProcessGroup(child, { graceMs: 30, closeStdin: true });
  expect(stdinEnded).toBe(true);
  expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
});

test("stopProcessGroup never hangs if close never fires even after SIGKILL", async () => {
  const child = new FakeProcess(undefined);
  const started = Date.now();
  await stopProcessGroup(child, { graceMs: 25, killGraceMs: 25 });
  const elapsed = Date.now() - started;
  expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(elapsed).toBeGreaterThanOrEqual(40);
  expect(elapsed).toBeLessThan(500);
});

test("stopProcessGroup skips process.kill(-pid, SIGKILL) when process is already closed", async () => {
  const killed: Array<{ pid: number; signal: string | number | undefined }> = [];
  const originalKill = process.kill;
  (process as unknown as { kill: (pid: number, signal?: string | number) => boolean }).kill = (pid, signal) => {
    killed.push({ pid, signal });
    return true;
  };
  try {
    const trackedClosed = new FakeProcess(424242);
    markProcessClosed(trackedClosed);
    await stopProcessGroup(trackedClosed, { graceMs: 50 });

    const hintedClosed = new FakeProcess(434343);
    await stopProcessGroup(hintedClosed, { graceMs: 50, closed: true });

    expect(killed).toEqual([]);
  } finally {
    process.kill = originalKill;
  }
});

test("stopProcessGroup reaps a stdio-detached stubborn grandchild when leader exits on SIGTERM", async () => {
  const child = await spawnAgent({
    harness: "t",
    program: "/bin/sh",
    args: ["-c", "(trap '' TERM; sleep 60 </dev/null >/dev/null 2>&1) & echo $!; trap 'exit 0' TERM; while true; do sleep 1; done"],
    detached: true,
  });
  const out = lineReader(child);
  const grandchild = Number(await out.next());
  try {
    expect(alive(grandchild)).toBe(true);
    await stopProcessGroup(child, { graceMs: 2_000 });
    for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(20);
    expect(alive(grandchild)).toBe(false);
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("spawnAgent detached children are signalled on parent process exit if not explicitly disposed", async () => {
  const launcher = new URL("../src/index.ts", import.meta.url).pathname;
  const script = `
    import { spawnAgent } from ${JSON.stringify(launcher)};
    const child = await spawnAgent({
      harness: "t",
      program: "/bin/sh",
      args: ["-c", "sleep 60"],
      detached: true,
    });
    console.log(String(child.pid));
    process.exit(0);
  `;
  const run = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  expect(run.exitCode).toBe(0);
  const pid = Number(run.stdout.toString().trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  try {
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(20);
    expect(alive(pid)).toBe(false);
  } finally {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});
