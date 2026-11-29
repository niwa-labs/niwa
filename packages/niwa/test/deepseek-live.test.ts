/**
 * Run with NIWA_LIVE=1, DSH_BIN and DEEPSEEK_API_KEY or
 * NIWA_DEEPSEEK_CREDENTIALS (a managed DeepSeek credentials file).
 * NIWA_DEEPSEEK_MODEL may name an exact ACP model value.
 */
import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { connect } from "@niwa-labs/client";
import { actionName } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { nono, onBoxManifest, realPlace, sandbox } from "@niwa-labs/sandbox";
import type { BoxRecord } from "@niwa-labs/sandbox";
import { eventually, live, ownerTokenOf, tempHome } from "@niwa-labs/testing";

import { deepseek, defaultComposition, HarnessInstanceRegistry } from "../src/index.ts";

const binary = process.env.DSH_BIN ?? "dsh";
const model = process.env.NIWA_DEEPSEEK_MODEL;
const credentials = process.env.NIWA_DEEPSEEK_CREDENTIALS;
const harness = "deepseek-live";
const turnTimeout = 120_000;
const missing = [
  ...(!live ? ["NIWA_LIVE=1"] : []),
  ...(!Bun.which(binary) ? [`executable ${binary}`] : []),
  ...(!credentials && !process.env.DEEPSEEK_API_KEY?.trim() ? ["DeepSeek credentials"] : []),
];
const liveTest = missing.length === 0 ? test : test.skip;
const boxedTest = Bun.which("nono") ? liveTest : test.skip;

async function call<T>(api: Awaited<ReturnType<typeof connect>>, name: string, input: unknown): Promise<T> {
  return await api.call(actionName(name), input) as T;
}

async function start(api: Awaited<ReturnType<typeof connect>>, cwd: string, prompt: string) {
  return call<{ session: string; ref: string; operation: string }>(api, "session.start", {
    harness, cwd, prompt,
  });
}

function wait(api: Awaited<ReturnType<typeof connect>>, session: string, operation: string) {
  return call<{ status: string; value?: string; how?: string }>(api, "session.turn-wait", {
    session, operation, timeoutMs: turnTimeout,
  });
}

async function journalEnded(api: Awaited<ReturnType<typeof connect>>, ref: string, turn: number, how: string) {
  await eventually(async () => {
    const rows = await api.records.read({ types: ["session.turn-ended"], limit: 100 });
    return rows.some(({ data }) => {
      const record = data as { session: string; turn: number; how: string };
      return record.session === ref && record.turn === turn && record.how === how;
    });
  });
}

async function prepareDshHome(home: string): Promise<void> {
  if (credentials) {
    await writeFile(join(home, ".credentials.yaml"), await readFile(credentials), { mode: 0o600 });
  } else if (process.env.DEEPSEEK_API_KEY) {
    await writeFile(join(home, ".credentials.yaml"), JSON.stringify({
      refs: { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY },
    }), { mode: 0o600 });
  }
}

liveTest("niwa serve runs dsh over ACP, cancels a turn and cold-resumes its native session", async () => {
  const niwa = await tempHome();
  const dsh = await tempHome();
  const work = await tempHome();
  const composition = join(work.path, "host.ts");
  const source = join(import.meta.dir, "../src/index.ts");
  const cli = join(import.meta.dir, "../bin/niwa.ts");
  const testing = join(import.meta.dir, "../../testing/src/index.ts");
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let api: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await prepareDshHome(dsh.path);
    await writeFile(composition, `
      import { deepseek, defaultComposition, HarnessInstanceRegistry } from ${JSON.stringify(source)};
      import { openBoxes } from ${JSON.stringify(testing)};
      const harnesses = new HarnessInstanceRegistry();
      harnesses.register(deepseek(${JSON.stringify({ id: harness, binary, home: dsh.path, model })}));
      export default defaultComposition({ home: ${JSON.stringify(niwa.path)}, harnesses, sandbox: openBoxes() });
    `);
    server = Bun.spawn([process.execPath, cli, "--home", niwa.path, "serve", composition], {
      cwd: work.path, stdout: "ignore", stderr: "inherit",
    });
    const child = server;
    await eventually(async () => {
      if (child.exitCode !== null) throw new Error(`niwa serve exited with ${child.exitCode}`);
      try {
        api = await connect({ home: niwa.path, id: "deepseek-live-client", token: ownerTokenOf(niwa.path) });
        return true;
      } catch {
        return false;
      }
    });
    if (!api) throw new Error("the Niwa client is unavailable");

    const started = await start(api, work.path, "Remember the number 4821. Reply with the single word: ready.");
    expect(await wait(api, started.session, started.operation)).toMatchObject({ status: "completed" });
    await journalEnded(api, started.ref, 1, "completed");

    await call(api, "session.send", {
      session: started.session, message: "Count from 1 to 200, one number per line.", operation: "cancel-this", track: true,
    });
    await call(api, "session.interrupt", { session: started.session });
    await journalEnded(api, started.ref, 2, "interrupted");

    await call(api, "session.end", { session: started.session, reason: "Test cold resume" });
    expect(await call(api, "session.resume", { session: started.session })).toMatchObject({ resumed: true, session: started.session, ref: started.ref });
    await call(api, "session.send", {
      session: started.session, message: "What number did I ask you to remember? Reply with the number only.",
      operation: "after-resume", track: true,
    });
    const answer = await wait(api, started.session, "after-resume");
    expect(answer.status).toBe("completed");
    expect(answer.value).toContain("4821");
    expect(await call(api, "session.get", { id: started.session })).toMatchObject({ ref: started.ref });
    await journalEnded(api, started.ref, 3, "completed");
  } finally {
    api?.close();
    if (server) {
      server.kill("SIGTERM");
      const gone = await Promise.race([server.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
      if (!gone) server.kill("SIGKILL");
      await server.exited;
    }
    await Promise.all([niwa.cleanup(), dsh.cleanup(), work.cleanup()]);
  }
}, 300_000);

boxedTest("nono applies the DeepSeek profile and the boxed dsh completes a turn", async () => {
  const niwa = await tempHome();
  const dsh = await tempHome();
  const work = await tempHome();
  const host = createNiwa({ home: niwa.path });
  const manifests: BoxRecord[] = [];
  const stop = onBoxManifest((record) => {
    if (record.harness === harness) manifests.push(record);
  });
  let api: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await prepareDshHome(dsh.path);
    const harnesses = new HarnessInstanceRegistry();
    harnesses.register(deepseek({ id: harness, binary, home: dsh.path, model }));
    host.use(...defaultComposition({ home: niwa.path, harnesses, sandbox: sandbox({ adapter: nono() }) }));
    await host.serve();
    api = await connect({ home: niwa.path, id: "deepseek-boxed-client", token: ownerTokenOf(niwa.path) });

    const started = await start(api, work.path, "Reply with the single word: boxed.");
    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.sandbox).toBe("nono");
    expect(manifests[0]?.spec.write).toContain(realPlace(dsh.path));
    expect(manifests[0]?.spec.net).toContain("api.deepseek.com");
    const answer = await wait(api, started.session, started.operation);
    expect(answer.status).toBe("completed");
    expect(answer.value?.toLowerCase()).toContain("boxed");
    await journalEnded(api, started.ref, 1, "completed");
  } finally {
    stop();
    api?.close();
    await host.close();
    await Promise.all([niwa.cleanup(), dsh.cleanup(), work.cleanup()]);
  }
}, 180_000);

test("live prerequisites are explicit", () => {
  if (missing.length) console.info(`DeepSeek live checks skipped. Required: ${missing.join(", ")}`);
  else if (!Bun.which("nono")) console.info("DeepSeek nono check skipped. Required: nono");
});
