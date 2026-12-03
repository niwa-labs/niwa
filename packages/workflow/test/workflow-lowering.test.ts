import { afterEach, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ts from "typescript";

import {
  METHOD_HELPER_NAME,
  SITE_HELPER_NAME,
  assignCallSites,
  currentWorkflowSite,
  formatStepKey,
  hashScriptClosure,
  installWorkflowSiteHelpers,
  transformWorkflowModule,
  transformWorkflowSource,
  withWorkflowSite,
} from "../src/lowering.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "niwa-lowering-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- hashScriptClosure -------------------------------------------------------------------

test("hashScriptClosure returns undefined for missing files and directories", () => {
  const dir = makeTempDir();
  expect(hashScriptClosure(join(dir, "missing.ts"))).toBeUndefined();
  expect(hashScriptClosure(dir)).toBeUndefined();
});

test("hashScriptClosure hashes entry and transitive local .ts, .js, and .json imports", () => {
  const dir = makeTempDir();
  const entry = join(dir, "workflow.ts");
  const helperTs = join(dir, "helper.ts");
  const utilJs = join(dir, "util.js");
  const configJson = join(dir, "config.json");

  writeFileSync(configJson, JSON.stringify({ retries: 2 }));
  writeFileSync(utilJs, `import cfg from "./config.json";\nexport const retries = cfg.retries;\n`);
  writeFileSync(helperTs, `import { retries } from "./util.js";\nexport const count = () => retries + 1;\n`);
  writeFileSync(
    entry,
    `import { z } from "zod";\nimport { count } from "./helper";\nexport const run = () => z.number().parse(count());\n`,
  );

  const initial = hashScriptClosure(entry);
  expect(initial).toBeDefined();
  expect(initial!.text).toContain("import { count }");
  expect(initial!.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(initial!.files).toEqual([configJson, entry, helperTs, utilJs].sort());

  // Editing the transitive .json file must change the closure hash.
  writeFileSync(configJson, JSON.stringify({ retries: 3 }));
  const afterJsonEdit = hashScriptClosure(entry);
  expect(afterJsonEdit).toBeDefined();
  expect(afterJsonEdit!.hash).not.toBe(initial!.hash);

  // Editing the transitive .js file must change the closure hash again.
  writeFileSync(utilJs, `import cfg from "./config.json";\nexport const retries = cfg.retries * 10;\n`);
  const afterJsEdit = hashScriptClosure(entry);
  expect(afterJsEdit).toBeDefined();
  expect(afterJsEdit!.hash).not.toBe(afterJsonEdit!.hash);

  // Editing the transitive .ts file must change the closure hash again.
  writeFileSync(helperTs, `import { retries } from "./util.js";\nexport const count = () => retries + 2;\n`);
  const afterTsEdit = hashScriptClosure(entry);
  expect(afterTsEdit).toBeDefined();
  expect(afterTsEdit!.hash).not.toBe(afterJsEdit!.hash);
});

test("hashScriptClosure handles cyclic local imports deterministically", () => {
  const dir = makeTempDir();
  const a = join(dir, "a.ts");
  const b = join(dir, "b.ts");
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(a, `import { bVal } from "./b.ts";\nexport const aVal = 1;\nexport const sum = () => aVal + bVal;\n`);
  writeFileSync(b, `import { aVal } from "./a.ts";\nexport const bVal = aVal + 1;\n`);

  const first = hashScriptClosure(a);
  const second = hashScriptClosure(a);
  expect(first).toBeDefined();
  expect(first!.files).toEqual([a, b].sort());
  expect(first!.hash).toBe(second!.hash);
});

// --- formatStepKey -----------------------------------------------------------------------

test("formatStepKey honors explicit labels, lexical siteId counts, branches, and dynamic fallback", () => {
  const counts = new Map<string, number>();

  // Explicit label always wins.
  expect(formatStepKey(undefined, "foo", "ask#1", counts)).toBe("label:foo");
  expect(formatStepKey("p1.0", "bar", "niwa.rev.read#2", counts)).toBe("label:bar");
  expect(formatStepKey("@myscope.branch", "baz", "sleep#1", counts)).toBe("label:baz");
  expect(() => formatStepKey(undefined, "bad~label", "ask#1", counts)).toThrow(/~/);

  // Unlabeled siteId at root: first pass has no @n, loop passes use @2, @3, ...
  expect(formatStepKey(undefined, undefined, "ask#2", counts)).toBe("ask#2");
  expect(formatStepKey(undefined, undefined, "ask#2", counts)).toBe("ask#2@2");
  expect(formatStepKey(undefined, undefined, "ask#2", counts)).toBe("ask#2@3");
  expect(formatStepKey(undefined, undefined, "sleep#1", counts)).toBe("sleep#1");

  // Unlabeled siteId inside branches keeps independent per-branch counters.
  expect(formatStepKey("p1.0", undefined, "ask#2", counts)).toBe("p1.0.ask#2");
  expect(formatStepKey("p1.1", undefined, "ask#2", counts)).toBe("p1.1.ask#2");
  expect(formatStepKey("p1.0", undefined, "ask#2", counts)).toBe("p1.0.ask#2@2");

  // Dynamic fallback without siteId increments ordinal per branch.
  expect(formatStepKey(undefined, undefined, undefined, counts)).toBe("call-1");
  expect(formatStepKey(undefined, undefined, undefined, counts)).toBe("call-2");
  expect(formatStepKey("p1.0", undefined, undefined, counts)).toBe("p1.0.call-1");
  expect(formatStepKey("p1.0", undefined, undefined, counts)).toBe("p1.0.call-2");
});

// --- AST Call-Site Lowering & Insertion Stability ----------------------------------------

test("inserting sleep, niwa actions, or other ask kinds above does not shift existing siteIds", () => {
  const before = `
    export default workflow({ description: "stable" }, async () => {
      const answer = await ask({ model: "fast" }, "check?");
      const s = session({ harness: "claude-code" });
      await s.ask("plan");
      await s.send("implement");
      await s.end();
      await niwa.rev.write({ ok: true });
      await ask.confirm("ship?");
      return answer;
    });
  `;

  const after = `
    export default workflow({ description: "stable" }, async () => {
      await sleep("5s");
      await niwa.foo.bar({ ping: 1 });
      await niwa.rev.read({ id: 42 });
      await ask.text("comment?");
      const answer = await ask({ model: "fast" }, "check?");
      const s = session({ harness: "claude-code" });
      await s.ask("plan");
      await s.send("implement");
      await s.end();
      await niwa.rev.write({ ok: true });
      await ask.confirm("ship?");
      return answer;
    });
  `;

  const beforeSites = assignCallSites(before, "script.ts");
  const afterSites = assignCallSites(after, "script.ts");

  const byKind = (sites: typeof beforeSites, kind: string) =>
    sites.filter((s) => s.kind === kind).map((s) => s.siteId);

  expect(byKind(afterSites, "ask")).toEqual(byKind(beforeSites, "ask"));
  expect(byKind(afterSites, "ask")).toEqual(["ask#1"]);
  expect(byKind(afterSites, "session")).toEqual(["session#1"]);
  expect(byKind(afterSites, "session.ask")).toEqual(["session.ask#1"]);
  expect(byKind(afterSites, "session.send")).toEqual(["session.send#1"]);
  expect(byKind(afterSites, "session.end")).toEqual(["session.end#1"]);
  expect(byKind(afterSites, "niwa.rev.write")).toEqual(["niwa.rev.write#1"]);
  expect(byKind(afterSites, "ask.confirm")).toEqual(["ask.confirm#1"]);

  expect(byKind(afterSites, "sleep")).toEqual(["sleep#1"]);
  expect(byKind(afterSites, "niwa.foo.bar")).toEqual(["niwa.foo.bar#1"]);
  expect(byKind(afterSites, "niwa.rev.read")).toEqual(["niwa.rev.read#1"]);
  expect(byKind(afterSites, "ask.text")).toEqual(["ask.text#1"]);
});

test("assignCallSites detects all workflow operations and ignores shadowed locals", () => {
  const code = `
    import { wait as externalWait } from "./local.ts";

    function shadowedExample(sleep: (ms: number) => void) {
      sleep(100);
      const ask = (msg: string) => msg;
      ask("not-a-workflow-call");
      return externalWait();
    }

    export default workflow({ description: "all ops" }, async () => {
      await ask({}, "a");
      await ask.confirm("b");
      await ask.choose("c", ["x", "y"]);
      await ask.choice("c2", ["x", "y"]);
      await ask.multi("m", ["x", "y"]);
      await ask.form("f", z.object({ ok: z.boolean() }));
      await ask.text("t");

      const s = session({});
      const r1 = await s.ask("q");
      const turn = await s.send("go");
      await turn.wait();
      await s.end();

      await sleep("1s");
      await wait("task.done");
      await niwa.rev.read({ id: 1 });
      await niwa["rev"]["write"]({ id: 1 });
      await scope("sc", async () => {
        await parallel([() => now(), () => random()]);
      });
      await race("rc", { a: () => read.state("tasks"), b: () => read.records({ types: ["t"] }) });
      const st = stream("st", { one: () => emit(Rec, {}) });
      await st.close();
      await turns.first([turn]);
      await turns.all([turn]);
      await agent("ops").tell("hi");
      await moveOnAfter("m", "5s", async () => {});
      await failAfter("f", "5s", async () => {});
      await pipeline([() => call("custom.act", {}), () => call(dynAction, {})]);
      return r1;
    });
  `;

  const sites = assignCallSites(code, "all-ops.ts");
  expect(sites.map((s) => s.siteId)).toEqual([
    "ask#1",
    "ask.confirm#1",
    "ask.choose#1",
    "ask.choice#1",
    "ask.multi#1",
    "ask.form#1",
    "ask.text#1",
    "session#1",
    "session.ask#1",
    "session.send#1",
    "turn.wait#1",
    "session.end#1",
    "sleep#1",
    "wait#1",
    "niwa.rev.read#1",
    "niwa.rev.write#1",
    "scope#1",
    "parallel#1",
    "now#1",
    "random#1",
    "race#1",
    "read.state#1",
    "read.records#1",
    "stream#1",
    "emit#1",
    "turns.first#1",
    "turns.all#1",
    "agent.tell#1",
    "moveOnAfter#1",
    "failAfter#1",
    "pipeline#1",
    "call.custom.act#1",
    "call#1",
  ]);
});

// --- Runtime Execution of Lowered Code ---------------------------------------------------

test("transformed workflow executes loops, parallel branches, explicit labels, lazy session open, and nested awaits", async () => {
  const source = `
    export default async function runWorkflow() {
      // 1. Explicit label + loop calls
      await ask({ label: "preflight" }, "check");
      for (let i = 0; i < 3; i++) {
        await ask({}, \`item-\${i}\`);
      }

      // 2. Nested await inside call arguments
      await ask({}, await ask.text("enter prompt"));

      // 3. Session with lazy open + send + turn.wait + end
      const s = session({});
      await s.ask("analyze");
      const turn = await s.send("build");
      await turn.wait();
      await s.end();

      // 4. Parallel branches sharing a helper call site
      const helper = async (tag: string) => ask({}, tag);
      await parallel([() => helper("left"), () => helper("right")]);
    }
  `;

  const counts = new Map<string, number>();
  const branchAls = new AsyncLocalStorage<string | undefined>();
  const recorded: Array<{ key: string; op: string }> = [];

  const recordKey = (op: string, label?: string): string => {
    const key = formatStepKey(branchAls.getStore(), label, currentWorkflowSite(), counts);
    recorded.push({ key, op });
    return key;
  };

  const ask = Object.assign(
    async (opts: { label?: string }, prompt: string) => recordKey(`ask:${prompt}`, opts?.label),
    { text: async (prompt: string) => recordKey(`ask.text:${prompt}`) },
  );

  const session = (_opts: Record<string, unknown>) => {
    const openSite = currentWorkflowSite();
    let opened = false;
    const ensureOpen = async () => {
      if (opened) return;
      opened = true;
      await withWorkflowSite(openSite, async () => {
        recordKey("session.open");
      });
    };
    return {
      ask: async (prompt: string) => {
        await ensureOpen();
        return recordKey(`session.ask:${prompt}`);
      },
      send: async (prompt: string) => {
        await ensureOpen();
        const k = recordKey(`session.send:${prompt}`);
        return { wait: async () => recordKey(`turn.wait:${k}`) };
      },
      end: async () => {
        recordKey("session.end");
      },
    };
  };

  const parallel = async (fns: Array<() => Promise<unknown>>) =>
    Promise.all(fns.map((fn, idx) => branchAls.run(`p1.${idx}`, fn)));

  const { code } = transformWorkflowModule(source, "exec.ts");
  const js = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;

  // Strip `export default` to evaluate function cleanly in memory with globals passed in.
  const body = js.replace("export default async function runWorkflow()", "async function runWorkflow()");
  installWorkflowSiteHelpers();
  const fn = new Function(
    "ask",
    "session",
    "parallel",
    `${body}\nreturn runWorkflow();`,
  ) as (askFn: typeof ask, sessionFn: typeof session, parallelFn: typeof parallel) => Promise<void>;

  await fn(ask, session, parallel);
  const keys = recorded.map((r) => r.key);
  expect(keys).toEqual([
    "label:preflight",
    "ask#2",
    "ask#2@2",
    "ask#2@3",
    "ask.text#1",
    "ask#3",
    "session#1",
    "session.ask#1",
    "session.send#1",
    "turn.wait#1",
    "session.end#1",
    "p1.0.ask#4",
    "p1.1.ask#4",
  ]);
});

test("transformed TypeScript with generics, interfaces, non-null assertions, and optional chaining typechecks and runs", async () => {
  const tsScript = `
    interface Review {
      ok: boolean;
      score: number;
    }

    type AskFn = <T>(prompt: string) => Promise<T>;
    interface SessionHandle {
      ask: AskFn;
    }

    declare function ask<T>(opts: { label?: string }, prompt: string): Promise<T>;
    declare function session(opts: Record<string, unknown>): SessionHandle;
    declare const niwa: { rev: { read: <T>(input: { id: number }) => Promise<T> } };

    export async function main(maybeSession?: SessionHandle): Promise<Review> {
      const a = await ask<Review>({}, "review");
      const b = await maybeSession?.ask<Review>("optional");
      const getS = (): SessionHandle | undefined => session({});
      const c = await getS()?.ask<Review>("from-fn");
      const d = await (niwa.rev.read<Review>({ id: 1 }) as Promise<Review>);
      const list: Array<Review | undefined> = [a, b, c, d];
      return list[3]!;
    }
  `;

  const { code, sites } = transformWorkflowSource(tsScript, "typed.ts");
  expect(sites.map((s) => s.siteId)).toEqual([
    "ask#1",
    "session.ask#1",
    "session#1",
    "session.ask#2",
    "niwa.rev.read#1",
  ]);

  // Verify the transformed TypeScript code typechecks cleanly with tsc when helper declarations are present.
  const ambient = `
    declare function ${SITE_HELPER_NAME}<F>(siteId: string, fn: F): F;
    declare function ${METHOD_HELPER_NAME}<T, K extends keyof T>(siteId: string, target: T, method: K): T[K];
  `;
  const virtualFile = "/virtual/typed.ts";
  const virtualAmbient = "/virtual/ambient.d.ts";
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options, true);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name === virtualFile || name === virtualAmbient || origFileExists(name);
  host.getSourceFile = (name, lang, onErr, create) => {
    if (name === virtualFile) return ts.createSourceFile(name, code, lang, true);
    if (name === virtualAmbient) return ts.createSourceFile(name, ambient, lang, true);
    return origGetSourceFile(name, lang, onErr, create);
  };
  const program = ts.createProgram([virtualAmbient, virtualFile], options, host);
  const diagnostics = [
    ...program.getSyntacticDiagnostics(program.getSourceFile(virtualFile)!),
    ...program.getSemanticDiagnostics(program.getSourceFile(virtualFile)!),
  ];
  expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);

  // Verify runtime execution of optional chaining short-circuiting and method binding.
  const js = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;
  const executable = js.replace("export async function main", "async function main");

  const seenSites: Array<string | undefined> = [];
  let sessionFactoryCalls = 0;
  installWorkflowSiteHelpers();
  const runMain = new Function(
    "ask",
    "session",
    "niwa",
    `${executable}\nreturn main(undefined);`,
  ) as (
    askFn: (opts: unknown, p: string) => Promise<unknown>,
    sessionFn: (opts: unknown) => unknown,
    niwaObj: unknown,
  ) => Promise<{ ok: boolean; score: number }>;

  const result = await runMain(
    async () => {
      seenSites.push(currentWorkflowSite());
      return { ok: true, score: 1 };
    },
    () => {
      sessionFactoryCalls += 1;
      seenSites.push(currentWorkflowSite());
      return {
        ask: async () => {
          seenSites.push(currentWorkflowSite());
          return { ok: true, score: 2 };
        },
      };
    },
    {
      rev: {
        read: async () => {
          seenSites.push(currentWorkflowSite());
          return { ok: true, score: 42 };
        },
      },
    },
  );

  expect(result).toEqual({ ok: true, score: 42 });
  // Optional `maybeSession?.ask` short-circuited (`undefined`), `getS()` evaluated once.
  expect(sessionFactoryCalls).toBe(1);
  expect(seenSites).toEqual(["ask#1", "session#1", "session.ask#2", "niwa.rev.read#1"]);
});
