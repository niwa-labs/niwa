// A request whose question is larger than a record holds is posted with its whole input, not the
// bounded stub the journal keeps.

import { expect, test } from "bun:test";

import { QuestionName, requestAsk, requests } from "@niwa-labs/requests";
import { createNiwa, eventually, tempHome } from "@niwa-labs/testing";

import { chatId, telegram } from "../src/index.ts";
import type { Bot } from "../src/index.ts";

const OWNER = chatId(4242);
const BIG = 450_000;

function fakeBot(): { readonly bot: Bot; readonly sent: string[] } {
  const sent: string[] = [];
  let next = 0;
  const bot: Bot = {
    async getUpdates(_offset, _timeout, signal) {
      if (signal?.aborted === true) return [];
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      return [];
    },
    async sendMessage(chat, text) {
      next += 1;
      sent.push(text);
      return { message_id: next as never, chat: { id: chat } };
    },
    async answerCallbackQuery() {},
  };
  return { bot, sent };
}

test("a telegram request with a >400 KiB input is posted from its whole input, not its stub", async () => {
  const home = await tempHome();
  const fake = fakeBot();
  const host = createNiwa({ home: home.path });
  try {
    const surface = telegram({ token: "test-token", owner: OWNER, speaksFor: "owner", bot: fake.bot });
    host.use(requests({ bind: surface.bind() }));
    host.use(surface);
    await host.serve();

    const detail = `detail-start-${String(BIG)}-${`d`.repeat(BIG)}-detail-end`;
    await host.call(requestAsk, {
      to: { kind: "owner" },
      from: { kind: "owner" },
      question: QuestionName.parse("telegram.large"),
      input: { kind: "text", title: "Large question", detail },
    });
    await eventually(() => fake.sent.length === 1, 5_000, "the large request should be posted");
    const shown = fake.sent[0] ?? "";
    expect(shown).toContain("Large question");
    expect(shown).toContain("detail-start-");
    expect(shown).not.toContain("bytes total");

    const created = await host.records.read({ types: ["request.created"] });
    expect(created).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(created[0]!.data))).toBeLessThan(16 * 1024);
  } finally {
    await host.close();
    await home.cleanup();
  }
});
