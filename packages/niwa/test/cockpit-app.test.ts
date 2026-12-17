// The cockpit app in a real browser: the built app, the web surface and a host with the base plugins.
//
//   1. the app starts: the import map shares one React with the modules the host lists, and the plugins' pages are loaded
//   2. the runs directory shows the runs in blocks by directory, each block naming its directory
//   3. a run page shows the phase plan, and the recompute control asks in place before it acts
//   4. an open question is answered from the requests page
//   5. the tasks page lists a task and shows its contract; the sessions page opens
//   6. nothing the page does is refused by its content security policy, and no script fails
//
// Skipped when the machine has no headless Chromium (see fixtures/browser.ts).

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildCockpit, cockpitApp } from "@niwa-labs/cockpit";
import { idSchema } from "@niwa-labs/core";
import { harnessId, sessionId } from "@niwa-labs/harness";
import { requestAnswer, requestAsk, requestGet } from "@niwa-labs/requests";
import { RequestAnswered } from "@niwa-labs/requests/records";
import { SessionStarted, SessionTurnStarted, sessionRef } from "@niwa-labs/sessions/records";
import { connectAsOwner, createNiwa, eventually, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";
import { taskCreate } from "@niwa-labs/tasks";
import { workflowCancel, workflowInspect, workflowStart, workflowWait } from "@niwa-labs/workflow";
import type { WebServer } from "@niwa-labs/web";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, ConsoleMessage, Page } from "playwright-core";

import { defaultComposition } from "../src/composition.ts";
import { NOTICE_PAGES, serveCockpit } from "../src/web.ts";
import { chromiumPath } from "./fixtures/browser.ts";

const executable = chromiumPath();
const run = executable === undefined ? describe.skip : describe;

run("the cockpit app in a browser", () => {
  let host: Host;
  let web: WebServer;
  let browser: Browser;
  let workDir: string;
  let cleanup: () => Promise<void>;
  let session: Awaited<ReturnType<BrowserContext["storageState"]>>;
  const problems: string[] = [];

  beforeAll(async () => {
    const home = await tempHome();
    workDir = home.path;
    const site = join(home.path, "site");
    await buildCockpit({ outDir: site });
    host = createNiwa({ home: home.path });
    host.use(...defaultComposition({ home: home.path, harnesses: [], git: { cleanup: false }, surface: {} }));
    await host.serve();

    const script = join(home.path, "ship.js");
    await mkdir(home.path, { recursive: true });
    await writeFile(
      script,
      `export default workflow({ phases: [{ title: "Plan" }, { title: "Build" }], output: z.string() }, async () => {
        phase("Plan");
        await now({ label: "plan" });
        phase("Build");
        return (await ask.confirm("Ship it?")) ? "shipped" : "held";
      });`,
    );
    const other = join(home.path, "plain.js");
    await writeFile(other, `export default workflow({ output: z.string() }, async () => { await now({ label: "tick" }); return "done"; });`);
    await host.call(workflowStart, { file: script, directory: "/work/alpha", label: "ship" });
    await host.call(workflowStart, { file: other, directory: "/work/beta", label: "plain" });
    await host.call(workflowStart, { file: other, directory: "/work/alpha", label: "plain-again" });

    await host.call(taskCreate, {
      kind: "change",
      description: "Move argument parsing",
      text: "Move the parsing of arguments into the cli package.",
      askedBy: { kind: "owner" },
      responsible: { kind: "agent", id: "rin" },
      reportTo: { kind: "owner" },
    });

    web = await serveCockpit({ home: home.path, port: 0, pages: NOTICE_PAGES, speaksFor: "owner", app: await cockpitApp({ root: site }) });
    browser = await chromium.launch({ executablePath: executable });
    // The login link works once: log in once and let every page of the tests carry the cookie.
    const login = await browser.newContext();
    await (await login.newPage()).goto(web.loginUrl, { waitUntil: "load" });
    session = await login.storageState();
    await login.close();
    cleanup = async () => {
      await browser.close();
      await web.close();
      await host.close();
      await home.cleanup();
    };
  }, 120_000);

  afterAll(async () => {
    await cleanup?.();
  });

  /** What the content security policy of the page refused so far. */
  async function violations(page: Page): Promise<string[]> {
    return (await page.evaluate("window.__violations")) as string[];
  }

  // A failed assertion must not leave a live SSE consumer for the remaining scenarios.
  afterEach(async () => {
    await Promise.all((browser?.contexts() ?? []).map(context => context.close()));
  });

  function screen(id: string) {
    return "/?tab=work&target=" + encodeURIComponent("niwa://screen/" + id);
  }

  function entity(kind: string, id: string) {
    return "/?tab=work&target=" + encodeURIComponent("niwa://entity/" + kind + "/" + encodeURIComponent(id));
  }

  async function open(path = screen("workflow.runs")): Promise<Page> {
    const context = await browser.newContext({ storageState: session });
    const page = await context.newPage();
    page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
    page.on("console", (message: ConsoleMessage) => {
      if (message.type() === "error") problems.push(`console: ${message.text()}`);
    });
    await page.addInitScript(`
      window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__violations.push(event.violatedDirective + " " + event.blockedURI);
      });
    `);
    await page.goto(`${web.url}${path}`, { waitUntil: "load" });
    return page;
  }

  test("navigation switches pages by keyboard, remembers preferences and fits a phone", async () => {
    const page = await open("/?tab=work");
    try {
      await page.getByRole("button", { name: "Светлая тема", exact: true }).click();
      await page.reload();
      await page.getByRole("button", { name: "Тёмная тема", exact: true }).waitFor();
      expect(await page.locator("html").getAttribute("data-theme")).toBe("light");
      await page.keyboard.press("Control+k");
      const commands = page.getByRole("dialog", { name: "Команды" });
      const search = commands.getByRole("searchbox", { name: "Запрос" });
      await search.fill("Приложения");
      await search.press("Tab");
      await page.keyboard.press("Enter");
      await page.waitForURL(url => url.searchParams.get("tab") === "apps");
      await page.getByText("Каталог приложений недоступен для этого подключения.").waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("navigation", { name: "Основное" }).getByRole("button", { name: "Работа" }).click();
      await page.getByRole("searchbox", { name: "Поиск работы" }).waitFor();
      expect(await commands.isVisible()).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await violations(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("the workspace filters registered projects and opens the phase track and workflow catalogue", async () => {
    const page = await open("/?tab=work");
    const projects = ["alpha", "beta"].map(name => ({ name, local: "/work/" + name, id: "fixture-" + name }));
    await page.route("**/api/call", async route => {
      const { action, input } = route.request().postDataJSON();
      if (action === "git.root.list") return route.fulfill({ json: { items: projects } });
      if (action === "git.root.get") return route.fulfill({ json: projects.find(p => p.id === input.id) });
      return route.continue();
    });
    await page.reload();
    const project = page.getByLabel("Проект", { exact: true });
    const main = page.getByRole("main");
    await project.selectOption("fixture-beta");
    await main.getByRole("button", { name: /Запуск plain / }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll("main article").length === 1);
    expect(new URL(page.url()).searchParams.get("root")).toBe("fixture-beta");
    await project.selectOption("fixture-alpha");
    await main.getByRole("button", { name: /Запуск ship / }).waitFor();
    expect(await main.getByRole("button", { name: /Запуск plain / }).count()).toBe(0);
    await main.getByRole("button", { name: /Запуск ship / }).click();
    const detail = page.getByRole("complementary");
    await detail.locator('[data-slot="run-page"] .nw-track').waitFor();
    const isolation = detail.getByRole("img", { name: "Сценарий · без песочницы" }).first();
    await page.keyboard.press("Tab");
    await isolation.focus();
    await page.getByRole("tooltip").filter({ hasText: "Сценарий · без песочницы" }).waitFor();
    await isolation.blur();
    await detail.getByRole("button", { name: "Назад" }).click();
    await main.getByRole("button", { name: /Запуск ship / }).waitFor();
    await page.goto(web.url + screen("workflow.runs"));
    const waiting = page.locator('[data-slot="run-row"]').filter({ hasText: "ship" }).first();
    await waiting.getByText("Ожидают ответа: 1").waitFor();
    await waiting.getByRole("img", { name: "Waiting" }).waitFor();
    expect(await waiting.locator(".nw-timeline").count()).toBe(0);
    const phases = waiting.getByLabel("Фазы");
    const planBox = (await phases.getByText("Plan", { exact: true }).boundingBox())!;
    const buildBox = (await phases.getByText("Build", { exact: true }).boundingBox())!;
    expect(buildBox.x).toBeGreaterThan(planBox.x);
    expect(buildBox.y).toBeCloseTo(planBox.y, 0);
    await page.getByRole("link", { name: "Каталог сценариев", exact: true }).click();
    await page.waitForSelector('[data-slot="workflows"]');
    expect(await page.getByRole("heading", { name: "Зарегистрированные сценарии" }).count()).toBe(1);
    await page.context().close();
  }, 60_000);

  test("agent isolation distinguishes three states and exposes a keyboard tooltip in both views", async () => {
    const page = await open();
    try {
      const row = page.locator('[data-slot="run-row"]').filter({ hasText: "ship" }).first();
      const link = row.getByRole("link", { name: "ship", exact: true });
      const address = (await link.getAttribute("href"))!;
      await page.route("**/api/call", async route => {
        const { action, input } = route.request().postDataJSON();
        if (action !== "workflow.inspect" || input.run !== new URL(address, web.url).searchParams.get("target")?.split("/").at(-1)) return route.continue();
        const response = await route.fetch();
        const inspection = await response.json();
        const seed = inspection.steps.find((step: { phase?: string }) => step.phase === "Plan");
        inspection.sessions ??= [];
        const at = inspection.origin.requestedAt;
        for (const [index, boxed] of [true, false, undefined].entries()) {
          const id = "s-abcd0" + index;
          inspection.sessions.push({ id, ref: "fixture agent-" + index, startedAt: at, boxed });
          inspection.steps.push({
            ...seed,
            phase: "Build",
            id: "fixture-start-" + index,
            key: "fixture-" + index,
            label: "Agent " + index,
            action: "session.start",
            session: id,
          });
        }
        await route.fulfill({ response, json: inspection });
      });
      await link.click();
      const detail = page.locator('[data-slot="run-page"]');
      const plain = "Агент · без песочницы";
      for (const name of ["Агент · в песочнице", plain, "Агент · нет данных об изоляции"]) {
        await detail.getByRole("img", { name, exact: true }).waitFor();
      }
      await page.keyboard.press("Tab");
      await detail.getByRole("img", { name: plain, exact: true }).focus();
      await page.getByRole("tooltip").filter({ hasText: plain }).waitFor({ timeout: 5000 });
      await page.getByRole("button", { name: "Развернуть", exact: true }).click();
      const panel = page.locator('[data-slot="run-page"]');
      await page.keyboard.press("Tab");
      await panel.getByRole("img", { name: plain, exact: true }).focus();
      await page.getByRole("tooltip").filter({ hasText: plain }).waitFor({ timeout: 5000 });
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("the desk opens a session transcript in its right column", async () => {
    const page = await open();
    const id = "s-123abc";
    try {
      await page.setViewportSize({ width: 1100, height: 540 });
      await page.route("**/api/call", async (route) => {
        const { action, input } = route.request().postDataJSON();
        if (action === "session.list") {
          await route.fulfill({ json: { total: 1, sessions: [
            { id, ref: "fixture sidebar", title: "Рабочая сессия", state: "running", cwd: "/work/alpha" },
          ] } });
        } else if (action === "session.read" && input.session === id) {
          const text = JSON.stringify({ answer: "Ответ из сессии\n\n- Проверки прошли" });
          await route.fulfill({ json: { records: [
            { kind: "assistant", text },
            { kind: "assistant", text: "\n\n" + "Длинный ответ в боковой панели.\n\n".repeat(45) },
          ] } });
        } else if (action === "session.get" && input.id === id) {
          await route.fulfill({ json: { state: "running" } });
        } else {
          await route.continue();
        }
      });
      await page.goto(web.url + "/?tab=work");
      const navigation = page.getByRole("navigation", { name: "Основное" });
      const runs = page.getByRole("main");
      const session = runs.getByRole("button", { name: /Рабочая сессия/ });
      await session.click();
      const sidebar = page.getByRole("complementary");
      const transcript = sidebar.getByRole("log");
      await transcript.getByText("Ответ из сессии", { exact: true }).waitFor();
      expect(await transcript.getByRole("listitem").getByText("Проверки прошли", { exact: true }).count()).toBe(1);
      expect(await runs.isVisible()).toBe(true);
      expect(await navigation.isVisible()).toBe(true);
      const current = new URL(page.url());
      expect(current.pathname).toBe("/");
      expect(current.searchParams.get("target")).toBe("niwa://entity/session/" + id);
      expect((await sidebar.boundingBox())!.x).toBeGreaterThan((await runs.boundingBox())!.x);
      for (const height of [540, 460]) {
        await page.setViewportSize({ width: 1100, height });
        await page.waitForFunction(() => {
          const panel = document.querySelector("aside");
          const log = panel?.querySelector('[role="log"]');
          return panel && log && panel.getBoundingClientRect().bottom <= window.innerHeight &&
            log.getBoundingClientRect().bottom <= window.innerHeight && log.scrollHeight > log.clientHeight;
        });
      }
      await sidebar.getByRole("button", { name: "Назад" }).click();
      await session.waitFor();
      expect(new URL(page.url()).searchParams.has("target")).toBe(false);
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("the runs page keeps the directory view", async () => {
    const page = await open(screen("workflow.runs"));
    await page.waitForSelector('[data-slot="run-block"]');
    const blocks = await page.$$eval('[data-slot="run-block"]', (nodes) => nodes.map((node) => ({ directory: node.getAttribute("data-directory"), runs: node.querySelectorAll('[data-slot="run-row"]').length })));
    expect(blocks.sort((a, b) => (a.directory ?? "").localeCompare(b.directory ?? ""))).toEqual([
      { directory: "/work/alpha", runs: 2 },
      { directory: "/work/beta", runs: 1 },
    ]);
    // The directory is written in its block.
    expect(await page.textContent('[data-directory="/work/alpha"] header')).toContain("/work/alpha");
    // The navigation has the pages the modules added.
    const links = await page.$$eval('nav[aria-label="Основное"] button', (nodes) => nodes.map((node) => node.textContent));
    expect(links).toEqual(expect.arrayContaining(["Сейчас", "Входящие", "Работа", "Приложения"]));
    expect(await violations(page)).toEqual([]);
    await page.context().close();
  }, 60_000);

  test("a run page shows its plan, and the controls ask in place before they act", async () => {
    const page = await open();
    await page.waitForSelector('[data-slot="run-row"]');
    await page.click('[data-slot="run-row"] a:has-text("ship")');
    await page.getByText("Управление фазами и шагами", { exact: true }).click();
    await page.waitForSelector('[data-slot="phase-plan"]');
    expect(await page.locator('[data-slot="run-directory"] button').getAttribute('title')).toBe("/work/alpha");
    const phases = await page.$$eval('[data-slot="plan-phase"]', (nodes) => nodes.map((node) => node.querySelector("span.truncate")?.textContent));
    expect(phases).toEqual(["Plan", "Build"]);
    // The run waits for an answer, so the current phase may be stopped and nothing may be recomputed under it.
    const stop = page.locator('[data-slot="plan-phase"] [data-slot="guard-button"][aria-label="Stop"]');
    await stop.first().press("Enter");
    await page.locator('[data-slot="guard-notice"]').filter({ hasText: "Ends the whole run" }).waitFor();
    await page.keyboard.press("Escape");
    await page.context().close();
  }, 60_000);

  test("a run is stopped from its page: the second press starts a countdown that can be undone, and the run ends when it runs out", async () => {
    const file = join(workDir, "hold.js");
    await writeFile(file, `export default workflow({ phases: [{ title: "Hold" }], output: z.string() }, async () => { phase("Hold"); return (await ask.confirm("Hold on?")) ? "yes" : "no"; });`);
    const { run } = await host.call(workflowStart, { file, directory: "/work/gamma", label: "hold" });
    const page = await open(entity("run", run));
    await page.getByText("Управление фазами и шагами", { exact: true }).click();
    await page.waitForSelector('[data-slot="plan-phase"] [aria-label="Stop"]');
    const stop = page.locator('[data-slot="plan-phase"] [data-slot="guard-button"][aria-label="Stop"]').first();
    const notice = page.locator('[data-slot="guard-notice"]');

    await stop.click();
    await notice.waitFor();
    expect(await notice.getAttribute("data-phase")).toBe("armed");
    await stop.click();
    await page.waitForSelector('[data-slot="guard-notice"][data-phase="pending"]');
    // Undone in time: nothing is stopped.
    await page.click('[data-slot="guard-notice"] button:has-text("Undo")');
    await page.waitForSelector('[data-slot="guard-notice"]', { state: "detached" });
    expect(await page.textContent('[data-slot="run-page"]')).not.toContain("Остановлен");

    // Exercise the bottom-anchored drawer. The new notice must not move
    // the pressed button away between pointerdown and pointerup.
    await page.getByRole("complementary").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await stop.click();
    await page.waitForSelector('[data-slot="guard-notice"][data-phase="armed"]');
    await stop.click();
    await page.waitForSelector('[data-slot="guard-notice"][data-phase="pending"]');
    await page.waitForSelector("text=Остановлен", { timeout: 15_000 });
    await page.context().close();
  }, 60_000);

  test("a finished run is computed again from its page, with the same two presses", async () => {
    const file = join(workDir, "plain.js");
    const { run } = await host.call(workflowStart, { file, directory: "/work/delta", label: "again" });
    await host.call(workflowWait, { run, timeoutMs: 10_000 });
    const before = (await host.call(workflowInspect, { run })).origin.requestedAt;
    const page = await open(entity("run", run));
    await page.getByText("Управление фазами и шагами", { exact: true }).click();
    const recompute = page.locator('[aria-label="Recompute from here"]').first();
    await recompute.waitFor();
    await recompute.click();
    await page.waitForSelector('[data-slot="guard-notice"][data-phase="armed"]');
    const warning = await page.textContent('[data-slot="guard-notice"]');
    expect(warning).toContain("Restart the run from the top");
    expect(warning).toContain("may repeat a message or another external change");
    expect((await host.call(workflowInspect, { run })).origin.requestedAt).toBe(before);
    await recompute.click();
    await page.waitForSelector('[data-slot="guard-notice"][data-phase="pending"]');
    const replacement = page.locator('[data-slot="run-superseded"] a');
    await replacement.waitFor({ timeout: 15_000 });
    const next = (await replacement.textContent())!;
    expect(next).not.toBe(run);
    expect((await host.call(workflowInspect, { run })).status?.supersededBy).toBe(next);
    const replay = await host.call(workflowWait, { run: next, timeoutMs: 10_000, includeResult: true });
    expect(replay.resumedFrom).toBe(run);
    expect(replay.outcome).toMatchObject({ status: "done", result: "done" });
    await page.context().close();
  }, 60_000);

  test("an open question is answered from the requests page", async () => {
    const page = await open(screen("requests.inbox"));
    const card = page.locator('[data-slot="request"]').filter({ hasText: "Ship it?" });
    await card.getByRole("button", { name: /run-/ }).waitFor();
    await card.locator("button[aria-pressed]").first().click();
    await card.locator('button[type="submit"]').click();
    await page.waitForSelector('text=Запросов без ответа нет.');
    await page.context().close();
  }, 60_000);

  test("the owner overrides an ordinary judge question from its card", async () => {
    const { id } = await host.call(requestAsk, {
      to: { kind: "agent", id: "judge" }, question: "fixture.judge", input: { kind: "text", title: "Which branch?" },
    });
    const page = await open(screen("requests.inbox"));
    try {
      const card = page.locator('[data-slot="request"]').filter({ hasText: "Which branch?" });
      await card.getByRole("textbox").fill("main");
      await card.getByRole("button", { name: "Ответить за адресата", exact: true }).click();
      await card.waitFor({ state: "detached" });
      expect(await host.call(requestGet, { id })).toMatchObject({ status: "answered", answer: { text: "main" } });
      const receipt = (await host.records.read({ types: [RequestAnswered.name] })).find((row) => RequestAnswered.schema.parse(row.data).id === id);
      expect(receipt).toMatchObject({ actor: { kind: "client", principal: { kind: "owner" }, issuedBy: "requests" }, data: { by: { kind: "owner" } } });
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("the tasks page lists a task, and its page shows the contract", async () => {
    const page = await open(screen("tasks.list"));
    await page.waitForSelector('[data-slot="task-row"]');
    expect(await page.textContent('[data-slot="task-row"]')).toContain("Move argument parsing");
    await page.click('[data-slot="task-row"] button:has-text("Move argument parsing")');
    await page.waitForSelector('[data-slot="task-page"]');
    expect(await page.textContent('[data-slot="task-page"]')).toContain("Move the parsing of arguments");
    await page.context().close();
  }, 60_000);

  test("the sessions page opens, and says so when the host has none", async () => {
    const page = await open(screen("sessions.list"));
    await page.waitForSelector("text=Сессий пока нет");
    await page.context().close();
  }, 60_000);

  test("the session composer respects composition, sends, steers, interrupts and resumes", async () => {
    const page = await open(screen("sessions.list"));
    const id = "s-abc123";
    const calls: unknown[] = [];
    let state = "idle";
    try {
      await page.route("**/api/call", async route => {
        const { action, input } = route.request().postDataJSON();
        if (action === "session.get") return route.fulfill({ json: { state } });
        if (action === "session.read") return route.fulfill({ json: { records: [
          { kind: "thinking", text: "Смотрю файлы" },
          { kind: "assistant", text: "**Готово**" },
        ] } });
        if (!["session.send", "session.interrupt", "session.resume"].includes(action)) return route.continue();
        calls.push([action, input]);
        state = action === "session.interrupt" ? "ended" : "running";
        await route.fulfill({ json: { interrupted: true, resumed: true, receipt: { status: "started" } } });
      });
      await page.goto(web.url + entity("session", id));
      await page.getByRole("button", { name: "Ход мыслей" }).click();
      await page.getByText("Смотрю файлы").waitFor();
      const input = page.getByPlaceholder("Написать агенту");
      await input.fill("Раз");
      await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
      await input.press("Shift+Enter");
      await input.pressSequentially("2");
      expect(await input.inputValue()).toBe("Раз\n2");
      expect(calls).toEqual([]);
      await input.press("Enter");
      const steer = page.getByPlaceholder("Уточнить задачу в текущем ходе");
      await steer.fill("Уточнение");
      await steer.press("Enter");
      await eventually(async () => calls.length === 2, 3000, "steering the running turn");
      await page.getByRole("button", { name: "Прервать ход" }).click();
      const resume = page.getByPlaceholder("Продолжить сессию");
      await resume.fill("Продолжай");
      await resume.press("Enter");
      await steer.waitFor();
      expect(calls).toEqual([
        ["session.send", { session: id, operation: expect.any(String), message: "Раз\n2" }],
        ["session.send", { session: id, operation: expect.any(String), message: "Уточнение", into: "turn" }],
        ["session.interrupt", { session: id }],
        ["session.resume", { session: id, prompt: "Продолжай" }],
      ]);
    } finally {
      await page.context().close();
    }
  }, 30_000);

  test("inline answers keep the task and question and never reply to the owner", async () => {
    const page = await open(screen("messages.list"));
    page.setDefaultTimeout(4500);
    const from = { kind: "agent", id: "rin" };
    const answers: unknown[] = [];
    try {
      await page.route("**/api/call", async route => {
        const { action, input } = route.request().postDataJSON();
        if (action === "message.get") return route.fulfill({ json: {
          id: input.id, from: input.id === "msg-123abc" ? from : { kind: "owner" },
          to: { kind: "owner" }, task: "task-abc123",
          body: { type: "question", text: "**Проверить?**", question: "q1", data: { scope: "niwa" } },
        } });
        if (action !== "message.send") return route.continue();
        answers.push(input);
        await route.fulfill({ json: { id: "msg-123def" } });
      });
      await page.goto(web.url + entity("message", "msg-123abc"));
      await page.locator('[data-streamdown="strong"]').filter({ hasText: "Проверить?" }).waitFor();
      await page.getByRole("complementary").getByText("niwa", { exact: true }).waitFor();
      const input = page.getByPlaceholder("Ответить · rin");
      await input.fill("Да");
      await input.press("Enter");
      await page.getByText("Ответ отправлен", { exact: false }).click();
      await page.getByText("msg-123def", { exact: true }).waitFor();
      expect(await page.locator(".nw-composer").count()).toBe(0);
      expect(answers).toEqual([{ to: from, task: "task-abc123", body: { type: "answer", question: "q1", text: "Да" } }]);
    } finally {
      await page.context().close();
    }
  }, 30_000);

  test("loading earlier turns keeps the first visible message in place", async () => {
    const page = await open(screen("sessions.list"));
    const id = "s-abc789";
    let earlierPages = 0;
    const records = Array.from({ length: 240 }, (_, n) => ({
      kind: "assistant", text: "Сообщение " + n, locator: "turn-" + n,
    }));
    try {
      page.setDefaultTimeout(5000);
      await page.route("**/api/call", async route => {
        const { action, input } = route.request().postDataJSON();
        if (action === "session.get") return route.fulfill({ json: { state: "idle" } });
        if (action !== "session.read") return route.continue();
        const older = input.window.before === "turn-200";
        if (older) earlierPages++;
        await route.fulfill({ json: {
          records: older ? records.slice(0, 200) : records.slice(200),
          page: { hasEarlier: !older },
        } });
      });
      await page.goto(web.url + entity("session", id));
      const log = page.getByRole("log");
      await log.getByText("Сообщение 239", { exact: true }).waitFor();
      await eventually(() => log.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight < 2), 5000, "starts pinned");
      await log.hover();
      await page.mouse.wheel(0, -20000);
      const anchor = log.locator('[data-transcript-key="turn-200"]');
      await log.locator('[data-transcript-key="turn-199"]').waitFor({ state: "attached" });
      await eventually(async () => {
        const offset = await anchor.evaluate(e => e.getBoundingClientRect().top - e.closest('[role="log"]')!.getBoundingClientRect().top);
        return Math.abs(offset - 48) < 2;
      }, 5000, "prepend preserves the offset below the earlier button");
      expect(earlierPages).toBe(1);
      expect(await log.locator("[data-transcript-key]").count()).toBeLessThan(80);
      await page.getByRole("button", { name: "К новым" }).click();
      await log.getByText("Сообщение 239", { exact: true }).waitFor();
    } finally {
      await page.context().close();
    }
  }, 30_000);

  test("the session transcript scrolls over expanded tool output and follows new messages at the bottom", async () => {
    const page = await open(screen("sessions.list"));
    const id = sessionRef(sessionId(harnessId("fixture"), "scroll"));
    await host.emit(SessionStarted, { session: id, id: idSchema("session").parse("s-5300ef") });
    const output = Array.from({ length: 80 }, (_, index) => `Output line ${index + 1}`).join("\n");
    const records = [
      { kind: "tool-call", callId: "long", name: "Long tool call" },
      { kind: "tool-result", callId: "long", output },
      { kind: "user", text: "Message after the tool" },
    ];
    try {
      await page.route("**/api/call", async (route) => {
        const { action, input } = route.request().postDataJSON();
        if (action === "session.read" && input.session === id) await route.fulfill({ json: { records } });
        else await route.continue();
      });
      await page.goto(web.url + entity("session", id));
      const chat = page.getByRole("log");
      const tool = chat.getByRole("button", { name: "Long tool call" });
      await tool.click();
      const payload = chat.locator('[data-slot="trace-collapsible-content"] .nw-value-text');
      await payload.waitFor();
      const scroll = () => chat.evaluate((node) => ({
        top: node.scrollTop,
        viewport: node.clientHeight,
        content: node.scrollHeight,
        pageTop: window.scrollY,
      }));
      if (process.env.NIWA_TEST_SCROLL_TRACE === "1") {
        await payload.evaluate(async (node) => {
          const panel = node.closest('[data-slot="trace-collapsible-content"]')!;
          await Promise.all(panel.getAnimations().map((animation) => animation.finished.catch(() => {})));
        });
        const chain = await payload.evaluate((node) => {
          const parents = [];
          for (let parent: Element | null = node; parent; parent = parent.parentElement) {
            const css = getComputedStyle(parent);
            parents.push({
              node: parent.getAttribute("data-slot") ?? parent.getAttribute("role") ?? parent.tagName,
              viewport: parent.clientHeight, content: parent.scrollHeight,
              overflowY: css.overflowY, overscrollY: css.overscrollBehaviorY,
            });
          }
          return parents;
        });
        console.info("Expanded tool scroll chain", JSON.stringify(chain));
        const before = await scroll();
        if (before.content <= before.viewport && await page.evaluate(() => document.documentElement.scrollHeight > innerHeight)) {
          const bounds = (await payload.boundingBox())!;
          const y = Math.min(bounds.y + bounds.height / 2, page.viewportSize()!.height - 32);
          await page.mouse.move(bounds.x + bounds.width / 2, y);
          await page.mouse.wheel(0, 180);
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const overChat = await scroll();
          await page.mouse.move(8, y);
          await page.mouse.wheel(0, 180);
          await eventually(async () => (await scroll()).pageTop > overChat.pageTop, 2_000, "the gutter should scroll the document");
          console.info("Baseline wheel", JSON.stringify({ before, overChat, gutter: await scroll() }));
        }
      }
      await eventually(async () => {
        const { content, viewport } = await scroll();
        return content > viewport + 400;
      }, 5_000, "the tool output should overflow the chat scrollport");
      const atBottom = () => chat.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop <= 2);
      await eventually(atBottom, 5_000, "expanding the tool at the bottom should follow the transcript");
      const start = await scroll();
      const pointer = await payload.evaluate((node) => {
        const bounds = node.closest('[role="log"]')!.getBoundingClientRect();
        const output = node.getBoundingClientRect();
        const x = (Math.max(bounds.left, output.left) + Math.min(bounds.right, output.right)) / 2;
        const y = (Math.max(bounds.top, output.top) + Math.min(bounds.bottom, output.bottom)) / 2;
        return { x, y, overOutput: node.contains(document.elementFromPoint(x, y)) };
      });
      expect(pointer.overOutput).toBe(true);
      await page.mouse.move(pointer.x, pointer.y);
      await page.mouse.wheel(0, -240);
      await eventually(async () => (await scroll()).top < start.top - 100, 5_000, "wheel up should scroll the chat");
      const up = await scroll();
      await page.mouse.wheel(0, 120);
      await eventually(async () => (await scroll()).top > up.top + 60, 5_000, "wheel down should scroll the chat");
      const down = await scroll();
      expect(down.pageTop).toBe(start.pageTop);
      await page.getByRole("button", { name: "К новым" }).click();
      await eventually(atBottom, 5_000, "the latest button should return to the bottom");

      records.push({ kind: "user", text: "New message at the bottom" });
      await host.emit(SessionTurnStarted, { session: id, turn: 1 });
      await chat.getByText("New message at the bottom", { exact: true }).waitFor();
      await eventually(atBottom, 5_000, "the transcript should follow new messages at the bottom");
      if (process.env.NIWA_TEST_SCROLL_TRACE === "1") {
        console.info("Session wheel and follow", JSON.stringify({ start, up, down, afterAppend: await scroll() }));
      }
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("an owner checks and registers a script, then fills its input schema and launches it", async () => {
    const file = join(workDir, "welcome.ts");
    await writeFile(file, 'export default workflow({description:"Welcome someone", input:z.object({ person:z.string() }), output:z.string()}, async ({person}) => "Hello " + person);');
    const catalogueReads: string[] = [];
    const page = await open(screen("workflow.workflows"));
    page.on("request", r => {
      if (r.url().endsWith("/api/call") && r.method() === "POST") {
        const { action } = r.postDataJSON();
        if (action === "workflow.list" || action === "workflow.get") catalogueReads.push(action);
      }
    });
    await page.getByRole("link", { name: "Регистрация", exact: true }).click();
    await page.getByLabel("Файл сценария на хосте").fill(file);
    await page.getByRole("button", { name: "Проверить", exact: true }).click();
    await page.getByText("Проверка пройдена", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Зарегистрировать", exact: true }).click();
    await page.getByRole("status").getByRole("link", { name: "Welcome someone" }).click();
    await page.locator('[data-slot="workflow-detail"]').waitFor();
    await page.getByRole("link", { name: "▶ Запустить", exact: true }).click();
    await page.getByLabel("person").fill("Cockpit");
    await page.getByRole("button", { name: "▶ Запустить", exact: true }).click();
    await page.getByText("Hello Cockpit", { exact: true }).waitFor();
    // Rendering a loaded catalogue must not trigger unbounded re-fetching.
    expect(catalogueReads.length).toBeLessThan(30);
    await page.context().close();
  }, 60_000);

  test("the tasks page has an owner form that creates a task", async () => {
    const page = await open(screen("tasks.list"));
    try {
      await page.getByRole("button", { name: "Создать задачу", exact: true }).click();
      const form = page.getByRole("complementary").locator("form");
      await form.getByRole("textbox", { name: "Тип", exact: true }).fill("review");
      await form.getByRole("textbox", { name: "Кратко", exact: true }).fill("Review cockpit forms");
      await form.getByRole("textbox", { name: "Описание", exact: true }).fill("Check the generated form.");
      await form.getByRole("button", { name: "Создать", exact: true }).click();
      await page.locator('[data-slot="task-page"]').filter({ hasText: "Review cockpit forms" }).waitFor();
      const created = (await host.records.read({ types: ["task.created"] })).at(-1);
      expect(created?.data).toMatchObject({
        kind: "review",
        description: "Review cockpit forms",
        text: "Check the generated form.",
        askedBy: { kind: "owner" },
        responsible: { kind: "owner" },
        reportTo: { kind: "owner" },
      });
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("all header phases are visible before the first phase entry", async () => {
    const file = join(workDir, "declared-plan.js");
    await writeFile(file, `export default workflow({
      phases: [{ title: "Read", detail: "Read three sources" }, { title: "Verify", detail: "Compare the findings" }]
    }, async () => {
      await ask.confirm("Begin reading?");
      phase("Read");
      await now();
      phase("Verify");
    });`);
    const { run } = await host.call(workflowStart, { file });
    const page = await open(entity("run", run));
    try {
      const plan = page.getByRole("list", { name: "План фаз" });
      await plan.getByRole("button", { name: /Compare the findings/ }).waitFor();
      expect(await plan.locator("button").allTextContents()).toEqual(["○ReadRead three sources", "○VerifyCompare the findings"]);
      expect(await plan.locator('[data-state="pending"]').count()).toBe(2);
      await page.getByRole("region", { name: "Шаги вне фаз" }).getByRole("link", { name: /Ответить/ }).waitFor();
      await page.goto(web.url + screen("workflow.runs"));
      const row = page.locator('[data-slot="run-row"]').filter({has: page.locator('a[href="' + entity("run", run) + '"]')}).first();
      await row.getByLabel("Фазы").waitFor();
      expect(await row.getByLabel("Фазы").innerText()).toContain("Verify");
    } finally {
      await page.context().close();
      await host.call(workflowCancel, { run });
    }
  }, 60_000);

  test("parallel sleeps have independent countdowns and animated paths that honour reduced motion", async () => {
    const file = join(workDir, "parallel-timers.js");
    await writeFile(file, `export default workflow({phases:[{title:"Prepare"},{title:"Check"},{title:"Report"}]}, async () => {
      phase("Prepare"); await now();
      phase("Check"); await parallel([()=>sleep("1h",{label:"one"}),()=>sleep("2h",{label:"two"})]);
    });`);
    const { run } = await host.call(workflowStart, { file, label:"parallel timers" });
    const page = await open(entity("run", run));
    try {
      const track = page.locator('[data-slot="run-page"] .nw-track');
      await track.locator(".nw-countdown").first().waitFor();
      expect(await track.locator(".nw-countdown").count()).toBe(2);
      const branch = track.locator('.nw-branch[data-activity="timer"]').first();
      expect(await branch.evaluate(el => getComputedStyle(el, "::before").animationDuration)).toBe("1.8s");
      await page.route("**/api/call", async route => {
        const { action, input } = route.request().postDataJSON();
        if (action !== "workflow.inspect" || input.run !== run) return route.continue();
        const response = await route.fetch();
        const inspection = await response.json();
        const step = inspection.steps.find((s: { phase?: string; waitEvent?: string }) =>
          s.phase === "Check" && s.waitEvent === "timer.slept");
        if (step) {
          step.action = "fixture.work";
          delete step.waitEvent;
        }
        await route.fulfill({ response, json: inspection });
      });
      await page.reload();
      const working = track.locator('.nw-branch[data-activity="working"]').first();
      await working.waitFor();
      expect(await working.evaluate(el => getComputedStyle(el, "::before").animationName)).toBe("nw-across");
      expect(await working.locator("em").evaluate(el => getComputedStyle(el).animationName)).toBe("nw-spin");
      await track.getByRole("button", { name: /Check/ }).filter({ has: page.locator('[data-activity="working"]') }).waitFor();
      await page.unroute("**/api/call");
      await page.goto(web.url + entity("run", run));
      await page.getByText("⑂ Параллельные ветки").waitFor();
      const clocks = page.locator(".nw-countdown");
      expect(await clocks.count()).toBe(2);
      expect(await clocks.first().getAttribute("datetime")).not.toBe(await clocks.last().getAttribute("datetime"));
      const previous = await clocks.first().textContent();
      await eventually(async () => await clocks.first().textContent() !== previous, 4000);
      const motion = () => page.evaluate<string[]>('document.getAnimations().map(a=>a.animationName).filter(n=>n?.startsWith("nw-"))');
      expect(await motion()).toEqual(expect.arrayContaining(["nw-breathe","nw-across","nw-down"]));
      await page.emulateMedia({ reducedMotion:"reduce" });
      expect(await motion()).toEqual([]);
      const plan = page.getByRole("list", { name: "План фаз" });
      expect(await plan.getByRole("button").count()).toBe(3);
      expect(await page.locator(".nw-step").count()).toBe(2);
      await plan.getByRole("button", { name: /Report/ }).click();
      await page.getByText("Фаза ещё не началась").waitFor();
      await plan.getByRole("button", { name: /Prepare/ }).click();
      expect(await page.locator(".nw-step").count()).toBe(1);
      await page.getByRole("button", { name: "Вертикально" }).click();
      await page.locator('[data-slot="vertical-phase-spine"]').waitFor();
      expect(await page.locator('[data-slot="vertical-phase-spine"] [data-phase-id="Check"]').getAttribute("data-phase-open")).toBe("true");
      await page.getByRole("button", { name: "Горизонтально" }).click();
      await page.getByRole("list", { name: "План фаз" }).waitFor();
      await page.locator(".nw-step a").first().click();
      await page.locator('#record-title').filter({ hasText:"Начат шаг" }).waitFor();
      expect(await violations(page)).toEqual([]);
    } finally {
      await page.context().close();
      await host.call(workflowCancel, { run });
    }
  }, 60_000);

  for (const terminal of ["done", "cancelled"] as const) {
    test(`a ${terminal} run drops cached activity and shows its final track on opening`, async () => {
      const directory = "/work/" + terminal;
      const file = join(workDir, terminal + "-track.js");
      await writeFile(file, `export default workflow({ phases: [{ title: "Track" }], output: z.boolean() }, async () => {
        phase("Track");
        return await ask.confirm("Finish this run?");
      });`);
      const { run } = await host.call(workflowStart, { file, directory, label: terminal + "-track" });
      const page = await open();
      let releaseInspection!: () => void;
      const finalInspection = new Promise<void>(resolve => { releaseInspection = resolve; });
      let received = false;
      try {
        await page.route("**/api/call", async route => {
          const { action, input } = route.request().postDataJSON();
          if (action !== "workflow.inspect" || input.run !== run) return route.continue();
          const response = await route.fetch();
          const inspection = await response.json();
          const finished = inspection.status.state === "finished";
          if (finished) {
            received = true;
            await finalInspection;
          }
          else {
            inspection.status.state = terminal === "cancelled" ? "paused" : "running";
            inspection.status.requests = [];
          }
          const at = inspection.origin.requestedAt;
          inspection.steps = [{
            phase: "Track",
            id: "fixture-step",
            key: "fixture",
            label: finished ? "Final agent step" : "Active agent step",
            action: "session.start.ncode-flash",
            startedAt: at,
            status: finished ? terminal === "done" ? "completed" : "cancelled" : "running",
          }];
          await route.fulfill({ response, json: inspection });
        });
        await page.goto(web.url + entity("run", run));
        const row = page.locator('[data-slot="run-page"]');
        await row.getByText("Active agent step").first().waitFor();
        await row.locator(`.nw-activity[data-activity="${terminal === "done" ? "working" : "paused"}"]`).waitFor();

        if (terminal === "done") {
          const owner = await connectAsOwner(workDir);
          try {
            await eventually(async () => (await owner.call(workflowInspect, { run })).status?.requests?.length === 1);
            const request = (await owner.call(workflowInspect, { run })).status.requests[0]!;
            await owner.call(requestAnswer, { id: request, answer: { ids: ["yes"] } });
          } finally {
            await owner.close();
          }
        } else {
          await host.call(workflowCancel, { run });
        }
        // A terminal summary can arrive before the full track. Check the
        // directory independently while the inspection response is held.
        await eventually(() => received, 10_000, "a live notice requests the terminal track");
        await page.getByRole("main").getByRole("button", { name: new RegExp(terminal + "-track .*finished") }).waitFor();
        releaseInspection();
        await row.getByRole("img", { name: "finished", exact: true }).waitFor();
        await row.getByText("Final agent step").first().waitFor();
        expect(await row.locator("[data-activity]").count()).toBe(0);
        expect(await row.getByText("Active agent step").count()).toBe(0);

        // The dashboard uses the terminal summary. Opening the detail fetches the complete track.
        await page.goto(web.url + screen("workflow.runs"));
        const item = page.locator('[data-slot="run-row"]').filter({ hasText: terminal + "-track" });
        await item.locator('a[href="' + entity("run", run) + '"]').first().click();
        const detail = page.getByRole("complementary");
        await detail.getByText("Final agent step").first().waitFor();
        expect(await detail.getByText("Active agent step").count()).toBe(0);
        expect(await row.locator("[data-activity]").count()).toBe(0);
      } finally {
        releaseInspection();
        await page.unrouteAll({ behavior: "wait" });
        await page.context().close();
      }
    }, 60_000);
  }

  test("one copy of React serves the app and the modules, and nothing was refused or failed", async () => {
    const page = await open(screen("workflow.runs"));
    await page.waitForSelector('[data-slot="run-block"]');
    const shared = (await page.evaluate(`(async () => {
      const map = JSON.parse(document.querySelector('script[type="importmap"]').textContent);
      const [a, b] = await Promise.all([import(map.imports.react), import(map.imports.react)]);
      return { same: a === b, keys: Object.keys(map.imports) };
    })()`)) as { same: boolean; keys: string[] };
    expect(shared.same).toBe(true);
    expect(shared.keys).toEqual(expect.arrayContaining(["react", "react-dom", "@niwa-labs/ui", "@niwa-labs/surface/contract", "@niwa-labs/ui-kit", "@tanstack/react-query"]));
    expect(await violations(page)).toEqual([]);
    await page.context().close();
    expect(problems).toEqual([]);
  }, 60_000);
});
