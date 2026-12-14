// The cockpit app in a real browser: the built app, the web surface and a host with the base plugins.
//
//   1. the app starts: the import map shares one React with the modules the host lists, and the plugins' pages are loaded
//   2. the home page shows the runs in blocks by directory, each block naming its directory
//   3. a run page shows the phase plan, and the recompute control asks in place before it acts
//   4. an open question is answered from the requests page
//   5. the tasks page lists a task and shows its contract; the sessions page opens
//   6. nothing the page does is refused by its content security policy, and no script fails
//
// Skipped when the machine has no headless Chromium (see fixtures/browser.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildCockpit, cockpitApp } from "@niwa-labs/cockpit";
import { harnessId, sessionId } from "@niwa-labs/harness";
import { requestAnswer, requestAsk, requestGet, requests } from "@niwa-labs/requests";
import { RequestAnswered } from "@niwa-labs/requests/records";
import { SessionTurnStarted, sessionRef } from "@niwa-labs/sessions/records";
import { baseStack, connectAsOwner, createNiwa, eventually, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";
import { taskCreate } from "@niwa-labs/tasks";
import { workflow, workflowCancel, workflowInspect, workflowStart, workflowWait } from "@niwa-labs/workflow";
import type { WebServer } from "@niwa-labs/web";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, ConsoleMessage, Page } from "playwright-core";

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
    host.use(...baseStack().plugins.filter((plugin) => plugin.name !== "requests"), requests(), workflow());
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

  async function open(path = "/"): Promise<Page> {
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
    const page = await open("/runs");
    try {
      await page.getByRole("button", { name: "Свернуть навигацию" }).click();
      await page.getByRole("button", { name: "Включить светлую тему" }).click();
      await page.reload();
      await page.getByRole("button", { name: "Развернуть навигацию" }).waitFor();
      expect(await page.locator("html").getAttribute("data-theme")).toBe("light");
      await page.keyboard.press("Control+k");
      const search = page.getByRole("combobox", { name: "Найти раздел" });
      await search.fill("таймеры");
      await search.press("Enter");
      await page.waitForURL("**/timers");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Открыть навигацию" }).click();
      const drawer = page.getByRole("dialog", { name: "Навигация" });
      expect(await drawer.locator('[aria-current="page"]').textContent()).toBe("Таймеры");
      await drawer.getByRole("link", { name: "Сессии", exact: true }).click();
      await page.waitForURL("**/sessions");
      expect(await drawer.isVisible()).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await violations(page)).toEqual([]);
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("the desk shows the four states, filters both projects and opens the workflow catalogue", async () => {
    const page = await open();
    await page.waitForSelector(".desk-strip button[data-kind=decision]");
    const waiting = page.locator('[data-slot="run-row"]').filter({has:page.locator('a[href^="/requests/"]')}).first();
    await waiting.getByLabel("Фазы").waitFor();
    expect(await waiting.locator(".nw-timeline").count()).toBe(0);
    expect(await waiting.getByLabel("Фазы").innerText()).toContain("Build");
    const [plan, build] = await waiting.getByLabel("Фазы").locator(":scope > li").all();
    const planBox = (await plan!.boundingBox())!;
    const buildBox = (await build!.boundingBox())!;
    expect(buildBox.x).toBeGreaterThan(planBox.x);
    expect(buildBox.y).toBeCloseTo(planBox.y, 0);
    await waiting.getByRole("link", { name: "ship", exact: true }).click();
    const detail = page.getByRole("complementary", { name: "Запуск" });
    await detail.locator('[data-slot="run-page"] .nw-track[data-detail="false"]').waitFor();
    expect(await waiting.locator(".nw-timeline").count()).toBe(0);
    await detail.getByRole("button", { name: "К сводке" }).click();
    const isolation = waiting.getByRole("img", { name: "Сценарий · без песочницы" });
    await isolation.focus();
    await page.getByRole("tooltip").filter({ hasText: "Сценарий · без песочницы" }).waitFor();
    await isolation.blur();
    expect(await waiting.locator(".nw-sequence").count()).toBe(0);
    expect(await waiting.locator('a[href^="/requests"]').count()).toBe(1);
    await page.getByLabel("Проект", { exact: true }).selectOption("/work/beta");
    await page.waitForFunction(() => document.querySelectorAll('[data-slot="run-row"]').length === 1);
    expect(await page.locator('[data-slot="run-row"]').innerText()).toContain("plain");
    expect(await page.locator(".desk-strip button").count()).toBe(4);
    await page.getByText("Каталог сценариев", { exact: true }).click();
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
        if (action !== "workflow.inspect" || input.run !== address.split("/").at(-1)) return route.continue();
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
            id: "fixture-start-" + index,
            key: "fixture-" + index,
            label: "Agent " + index,
            action: "session.start",
            session: id,
          });
        }
        await route.fulfill({ response, json: inspection });
      });
      await page.reload();
      const plain = "Агент · без песочницы";
      for (const name of ["Агент · в песочнице", plain, "Агент · нет данных об изоляции"]) {
        await row.getByRole("img", { name, exact: true }).waitFor();
      }
      await page.keyboard.press("Tab");
      await row.getByRole("img", { name: plain, exact: true }).focus();
      await page.getByRole("tooltip").filter({ hasText: plain }).waitFor({ timeout: 5000 });
      await link.click();
      const panel = page.getByRole("complementary", { name: "Запуск" });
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
      await page.goto(web.url + "/?project=%2Fwork%2Falpha");
      const navigation = page.getByRole("navigation", { name: "Разделы" });
      const runs = page.locator('[data-slot="runs-tile"]');
      const session = page.getByRole("complementary", { name: "Сводка" }).getByRole("link", { name: /Рабочая сессия/ });
      await session.click();
      const sidebar = page.getByRole("complementary", { name: "Сессия" });
      const transcript = sidebar.getByRole("log");
      await transcript.getByText("Ответ из сессии", { exact: true }).waitFor();
      expect(await transcript.getByRole("listitem").getByText("Проверки прошли", { exact: true }).count()).toBe(1);
      expect(await runs.isVisible()).toBe(true);
      expect(await navigation.isVisible()).toBe(true);
      const current = new URL(page.url());
      expect(current.pathname).toBe("/");
      expect(current.searchParams.get("project")).toBe("/work/alpha");
      expect((await sidebar.boundingBox())!.x).toBeGreaterThan((await runs.boundingBox())!.x);
      for (const height of [540, 460]) {
        await page.setViewportSize({ width: 1100, height });
        await page.waitForFunction(() => {
          const panel = document.querySelector(".desk-home-chat");
          const log = panel?.querySelector('[role="log"]');
          return panel && log && panel.getBoundingClientRect().bottom <= window.innerHeight &&
            log.getBoundingClientRect().bottom <= window.innerHeight && log.scrollHeight > log.clientHeight;
        });
      }
      await sidebar.getByRole("button", { name: "К сводке" }).click();
      await session.waitFor();
      expect(new URL(page.url()).searchParams.has("panel")).toBe(false);
    } finally {
      await page.context().close();
    }
  }, 60_000);

  test("the runs page keeps the directory view", async () => {
    const page = await open("/runs");
    await page.waitForSelector('[data-slot="run-block"]');
    const blocks = await page.$$eval('[data-slot="run-block"]', (nodes) => nodes.map((node) => ({ directory: node.getAttribute("data-directory"), runs: node.querySelectorAll('[data-slot="run-row"]').length })));
    expect(blocks.sort((a, b) => (a.directory ?? "").localeCompare(b.directory ?? ""))).toEqual([
      { directory: "/work/alpha", runs: 2 },
      { directory: "/work/beta", runs: 1 },
    ]);
    // The directory is written in its block.
    expect(await page.textContent('[data-directory="/work/alpha"] header')).toContain("/work/alpha");
    // The navigation has the pages the modules added.
    const links = await page.$$eval('nav[aria-label="Разделы"] a', (nodes) => nodes.map((node) => node.textContent));
    expect(links).toEqual(expect.arrayContaining(["Пульт", "Сценарии", "Запуски", "Сессии", "Запросы", "Задачи"]));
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
    await stop.first().click();
    expect(await page.textContent('[data-slot="phase-plan"]')).toContain("Ends the whole run");
    await page.keyboard.press("Escape");
    await page.context().close();
  }, 60_000);

  test("a run is stopped from its page: the second press starts a countdown that can be undone, and the run ends when it runs out", async () => {
    const file = join(workDir, "hold.js");
    await writeFile(file, `export default workflow({ phases: [{ title: "Hold" }], output: z.string() }, async () => { phase("Hold"); return (await ask.confirm("Hold on?")) ? "yes" : "no"; });`);
    const { run } = await host.call(workflowStart, { file, directory: "/work/gamma", label: "hold" });
    const page = await open(`/runs/${run}`);
    await page.getByText("Управление фазами и шагами", { exact: true }).click();
    await page.waitForSelector('[data-slot="plan-phase"] [aria-label="Stop"]');
    const stop = page.locator('[aria-label="Stop"]').first();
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

    await stop.click();
    await stop.click();
    await page.waitForSelector("text=Остановлен", { timeout: 15_000 });
    await page.context().close();
  }, 60_000);

  test("a finished run is computed again from its page, with the same two presses", async () => {
    const file = join(workDir, "plain.js");
    const { run } = await host.call(workflowStart, { file, directory: "/work/delta", label: "again" });
    await host.call(workflowWait, { run, timeoutMs: 10_000 });
    const before = (await host.call(workflowInspect, { run })).origin.requestedAt;
    const page = await open(`/runs/${run}`);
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
    const page = await open("/requests");
    await page.waitForSelector('[data-slot="request"]');
    expect(await page.textContent('[data-slot="request"]')).toContain("Ship it?");
    await page.locator('[data-slot="request"] [data-slot="workflow-run-chip"] [data-slot="workflow-run-rail"]').waitFor();
    await page.click('[data-slot="request"] button[aria-pressed]:first-of-type');
    await page.click('[data-slot="request"] button[type="submit"]');
    await page.waitForSelector('text=Запросов без ответа нет.');
    await page.context().close();
  }, 60_000);

  test("the owner overrides an ordinary judge question from its card", async () => {
    const { id } = await host.call(requestAsk, {
      to: { kind: "agent", id: "judge" }, question: "fixture.judge", input: { kind: "text", title: "Which branch?" },
    });
    const page = await open("/requests");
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
    const page = await open("/tasks");
    await page.waitForSelector('[data-slot="task-row"]');
    expect(await page.textContent('[data-slot="task-row"]')).toContain("Move argument parsing");
    await page.click('[data-slot="task-row"] a:has-text("Move argument parsing")');
    await page.waitForSelector('[data-slot="task-page"]');
    expect(await page.textContent('[data-slot="task-page"]')).toContain("Move the parsing of arguments");
    await page.context().close();
  }, 60_000);

  test("the sessions page opens, and says so when the host has none", async () => {
    const page = await open("/sessions");
    await page.waitForSelector("text=Сессий пока нет");
    await page.context().close();
  }, 60_000);

  test("the session composer respects composition, sends, steers, interrupts and resumes", async () => {
    const page = await open("/sessions");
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
      await page.goto(web.url + "/sessions/" + id);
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
        ["session.send", { session: id, message: "Раз\n2" }],
        ["session.send", { session: id, message: "Уточнение", into: "turn" }],
        ["session.interrupt", { session: id }],
        ["session.resume", { session: id, prompt: "Продолжай" }],
      ]);
    } finally {
      await page.context().close();
    }
  }, 30_000);

  test("inline answers keep the task and question and never reply to the owner", async () => {
    const page = await open("/messages");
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
      await page.goto(web.url + "/messages/msg-123abc");
      await page.locator('[data-streamdown="strong"]').filter({ hasText: "Проверить?" }).waitFor();
      await page.locator("main").getByText("niwa", { exact: true }).waitFor();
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
    const page = await open("/sessions");
    const id = "s-abc789";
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
        await route.fulfill({ json: {
          records: older ? records.slice(0, 200) : records.slice(200),
          page: { hasEarlier: !older },
        } });
      });
      await page.goto(web.url + "/sessions/" + id);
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
      expect(await log.locator("[data-transcript-key]").count()).toBeLessThan(80);
      await page.getByRole("button", { name: "К новым" }).click();
      await log.getByText("Сообщение 239", { exact: true }).waitFor();
    } finally {
      await page.context().close();
    }
  }, 30_000);

  test("the session transcript scrolls over expanded tool output and follows new messages at the bottom", async () => {
    const page = await open("/sessions");
    const id = sessionRef(sessionId(harnessId("fixture"), "scroll"));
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
      await page.goto(`${web.url}/sessions/${encodeURIComponent(id)}`);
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
    const page = await open("/workflows");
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
    await page.context().close();
  }, 60_000);

  test("the tasks page has a host-schema form that creates a task", async () => {
    const page = await open("/tasks");
    try {
      await page.getByRole("button", { name: "Создать задачу", exact: true }).click();
      const form = page.locator(".desk-commands form");
      await form.getByRole("textbox", { name: "kind", exact: true }).fill("review");
      await form.getByRole("textbox", { name: "description", exact: true }).fill("Review cockpit forms");
      await form.getByRole("textbox", { name: "text", exact: true }).fill("Check the generated form.");
      const responsible = form.getByRole("group", { name: "responsible", exact: true });
      await responsible.getByRole("combobox").selectOption({ label: "owner" });
      await form.getByRole("button", { name: "Создать задачу", exact: true }).click();
      await page.locator('[data-slot="task-row"]').filter({ hasText: "Review cockpit forms" }).waitFor();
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
    const page = await open("/runs/" + run);
    try {
      const plan = page.getByRole("list", { name: "План фаз" });
      await plan.getByRole("button", { name: /Compare the findings/ }).waitFor();
      expect(await plan.locator("button").allTextContents()).toEqual(["○ReadRead three sources", "○VerifyCompare the findings"]);
      expect(await plan.locator('[data-state="pending"]').count()).toBe(2);
      await page.getByRole("region", { name: "Шаги вне фаз" }).getByRole("link", { name: /Ответить/ }).waitFor();
      await page.goto(web.url + "/runs");
      const row = page.locator('[data-slot="run-row"]').filter({has: page.locator('a[href="/runs/' + run + '"]')}).first();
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
    const page = await open();
    try {
      const track = page.locator("[data-slot=run-row]")
        .filter({ has: page.locator('a[href="/runs/' + run + '"]') }).getByLabel("Фазы");
      await track.locator(".nw-countdown").first().waitFor();
      expect(await track.locator(".nw-countdown").count()).toBe(2);
      const branch = track.locator('.nw-branch[data-activity="timer"]').first();
      expect(await branch.evaluate(el => getComputedStyle(el, "::before").animationDuration)).toBe("1.1s");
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
      expect(await track.locator(".nw-phase:has(.nw-branch[data-activity=working]) .nw-node")
        .evaluate(el => getComputedStyle(el).animationName)).toBe("nw-pulse");
      await page.unroute("**/api/call");
      await page.goto(web.url + "/runs/" + run);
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
      try {
        await page.route("**/api/call", async route => {
          const { action, input } = route.request().postDataJSON();
          if (action !== "workflow.inspect" || input.run !== run) return route.continue();
          const response = await route.fetch();
          const inspection = await response.json();
          const finished = inspection.status.state === "finished";
          if (finished) await finalInspection;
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
        await page.goto(web.url + "/?project=" + encodeURIComponent(directory));
        const row = page.locator('[data-slot="run-row"]').filter({ hasText: terminal + "-track" });
        await row.getByText("Active agent step").waitFor();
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
        await row.getByText(terminal === "done" ? "Выполнен" : "Остановлен", { exact: true }).waitFor();
        expect(await row.locator("[data-activity]").count()).toBe(0);
        expect(await row.getByText("Active agent step").count()).toBe(0);

        // The dashboard uses the terminal summary. Opening the detail fetches the complete track.
        await row.locator('a[href="/runs/' + run + '"]').first().click();
        releaseInspection();
        const detail = page.getByRole("complementary", { name: "Запуск" });
        await detail.getByText("Final agent step").first().waitFor();
        expect(await detail.getByText("Active agent step").count()).toBe(0);
        expect(await row.locator("[data-activity]").count()).toBe(0);
      } finally {
        releaseInspection();
        await page.context().close();
      }
    }, 60_000);
  }

  test("one copy of React serves the app and the modules, and nothing was refused or failed", async () => {
    const page = await open("/runs");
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
