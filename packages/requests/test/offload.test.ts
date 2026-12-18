// What happens to a request whose input or answer is larger than a record holds: it is kept as
// an artifact, read back whole by get, bounded by list/open, survives a restart, and old inline
// rows and records still decode.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { owner, recordId } from "@niwa-labs/core";
import type { Answer, ArtifactRef } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  QuestionName,
  RequestAnswered,
  RequestCreated,
  requestAnswer,
  requestCancel,
  requestCreate,
  requestGet,
  requestList,
  requestOpen,
  requestResolve,
  requests,
} from "../src/index.ts";
import { fold } from "../src/state.ts";
import { summarizeAnswer, summarizeQuestion } from "../src/offload.ts";
import { REQUESTS_MIGRATIONS, RequestStore } from "../src/store.ts";

const BIG = 450_000;

async function serve(home: string): Promise<Host> {
  const niwa = createNiwa({ home });
  niwa.use(requests({ bind: () => ({ kind: "owner" }) }));
  await niwa.serve();
  return niwa;
}

test("a >400 KiB request input and answer are kept as artifacts, read whole by get, bounded by list/open, and survive restart", async () => {
  const home = await tempHome();
  let niwa = await serve(home.path);
  try {
    const detail = `detail-${String(BIG)}-${`d`.repeat(BIG)}-end`;
    const input = { kind: "text" as const, title: "Large question", detail };
    const created = await niwa.call(requestCreate, {
      to: owner,
      question: QuestionName.parse("offload.large"),
      input,
    });
    const createdRecords = await niwa.records.read({ types: ["request.created"] });
    expect(createdRecords).toHaveLength(1);
    const createdData = createdRecords[0]!.data as {
      input: { title: string; detail?: string };
      inputArtifact?: ArtifactRef;
    };
    expect(createdData.inputArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(createdRecords[0]!.data))).toBeLessThan(16 * 1024);
    expect(createdData.input.title).toBe("Large question");
    expect(createdData.input.detail).toContain(String(Buffer.byteLength(detail)));
    const inputBytes = niwa.artifacts.read(createdData.inputArtifact!);
    expect(JSON.parse(new TextDecoder().decode(inputBytes))).toEqual(input);
    const inputArtifactPath = `<home>/artifacts/${createdData.inputArtifact!.digest.slice("sha256:".length)}`;
    expect(createdData.input.detail).toContain(inputArtifactPath);
    expect(createdData.input.detail).toContain('detail "full"');
    expect(
      JSON.parse(readFileSync(join(home.path, "artifacts", createdData.inputArtifact!.digest.slice("sha256:".length)), "utf8")),
    ).toEqual(input);

    const entity = await niwa.call(requestGet, { id: created.id });
    expect(entity.status).toBe("open");
    expect((entity.input as { kind: string; title: string; detail?: string }).detail).toBe(detail);

    const list = await niwa.call(requestList, { allStatuses: true });
    expect(list.items).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(4096);
    const open = await niwa.call(requestOpen, {});
    expect(open.requests).toHaveLength(1);
    expect(open.requests[0]!.title).toBe("Large question");
    expect(Buffer.byteLength(JSON.stringify(open))).toBeLessThan(4096);

    const answerText = `answer-${String(BIG)}-${`a`.repeat(BIG)}-end`;
    const answer: Answer = { text: answerText };
    const answered = await niwa.call(requestAnswer, { id: created.id, answer });
    expect(answered).toEqual({ id: created.id, accepted: true });
    const answeredRecords = await niwa.records.read({ types: ["request.answered"] });
    expect(answeredRecords).toHaveLength(1);
    const answeredData = answeredRecords[0]!.data as { answer: Answer; answerArtifact?: ArtifactRef };
    expect(answeredData.answerArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(answeredRecords[0]!.data))).toBeLessThan(16 * 1024);
    const answerBytes = niwa.artifacts.read(answeredData.answerArtifact!);
    expect(JSON.parse(new TextDecoder().decode(answerBytes))).toEqual(answer);
    if ("text" in answeredData.answer) {
      expect(answeredData.answer.text).toContain(
        `<home>/artifacts/${answeredData.answerArtifact!.digest.slice("sha256:".length)}`,
      );
      expect(answeredData.answer.text).toContain('request.get "' + created.id + '"');
    }

    const settled = await niwa.call(requestGet, { id: created.id });
    expect(settled.status).toBe("answered");
    expect(settled.answer).toEqual(answer);
    expect((settled.input as { kind: string; detail?: string }).detail).toBe(detail);
    const settledList = await niwa.call(requestList, { allStatuses: true });
    expect(Buffer.byteLength(JSON.stringify(settledList))).toBeLessThan(4096);

    await niwa.close();
    niwa = await serve(home.path);
    const after = await niwa.call(requestGet, { id: created.id });
    expect(after.status).toBe("answered");
    expect(after.answer).toEqual(answer);
    expect((after.input as { kind: string; detail?: string }).detail).toBe(detail);
  } finally {
    await niwa.close().catch(() => undefined);
    await home.cleanup();
  }
});

test("a >400 KiB cancellation reason is kept as an artifact and the record stays small", async () => {
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const created = await niwa.call(requestCreate, {
      to: owner,
      question: QuestionName.parse("offload.cancel"),
      input: { kind: "text", title: "Cancel me" },
    });
    const reason = `reason-${String(BIG)}-${`r`.repeat(BIG)}-end`;
    await niwa.call(requestCancel, { id: created.id, reason });
    const records = await niwa.records.read({ types: ["request.cancelled"] });
    expect(records).toHaveLength(1);
    const data = records[0]!.data as { reason?: string; reasonArtifact?: ArtifactRef };
    expect(data.reasonArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(records[0]!.data))).toBeLessThan(16 * 1024);
    expect(data.reason).toContain(String(Buffer.byteLength(reason)));
    const reasonHex = data.reasonArtifact!.digest.slice("sha256:".length);
    expect(data.reason).toContain(`<home>/artifacts/${reasonHex}`);
    expect(data.reason).toContain(`${String(Buffer.byteLength(reason))} bytes total`);
    expect(readFileSync(join(home.path, "artifacts", reasonHex), "utf8")).toBe(reason);
    expect(Buffer.from(niwa.artifacts.read(data.reasonArtifact!)).toString("utf8")).toBe(reason);
    const entity = await niwa.call(requestGet, { id: created.id });
    expect(entity.status).toBe("cancelled");
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("a >400 KiB answer provenance is kept with a resolvable artifact path because request.get hides it", async () => {
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const created = await niwa.call(requestCreate, {
      to: owner,
      question: QuestionName.parse("offload.provenance"),
      input: { kind: "text", title: "Provenance" },
    });
    const source = `source-${String(BIG)}-${`s`.repeat(BIG)}-end`;
    await niwa.call(requestResolve, { id: created.id, answer: { text: "fine" }, info: { source } });
    const records = await niwa.records.read({ types: ["request.answered"] });
    expect(records).toHaveLength(1);
    const data = records[0]!.data as { source?: string; sourceArtifact?: ArtifactRef };
    expect(data.sourceArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(records[0]!.data))).toBeLessThan(16 * 1024);
    const hex = data.sourceArtifact!.digest.slice("sha256:".length);
    expect(data.source).toContain(`<home>/artifacts/${hex}`);
    expect(data.source).toContain(`${String(Buffer.byteLength(source))} bytes total`);
    expect(readFileSync(join(home.path, "artifacts", hex), "utf8")).toBe(source);
    const state = await niwa.call(requestGet, { id: created.id });
    expect(state.status).toBe("answered");
    expect(state.answer).toEqual({ text: "fine" });
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("legacy inline request and answer rows decode without an artifact store after the artifact columns are added", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(REQUESTS_MIGRATIONS[0]!.sql!);
  const insert = sqlite.query(
    `INSERT INTO requests (id, seed_record_id, cause, status, question, to_json, from_json, from_client_id, answer_policy, input_json, deadline, answer_json, by_json, created_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const input = JSON.stringify({ kind: "text", title: "Legacy?" });
  insert.run(
    "req-111111",
    recordId("r1"),
    null,
    "open",
    "legacy.ask",
    JSON.stringify(owner),
    null,
    null,
    null,
    input,
    null,
    null,
    null,
    1,
  );
  insert.run(
    "req-222222",
    recordId("r2"),
    null,
    "answered",
    "legacy.done",
    JSON.stringify(owner),
    null,
    null,
    null,
    input,
    null,
    JSON.stringify({ text: "kept inline" }),
    JSON.stringify(owner),
    2,
  );
  for (const migration of REQUESTS_MIGRATIONS.slice(1)) sqlite.exec(migration.sql!);
  const client = drizzle(sqlite);
  const db: PluginDb = {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
  const store = new RequestStore(db, () => undefined);
  const openState = store.getById("req-111111" as never);
  expect(openState?.status).toBe("open");
  expect(openState?.created.input).toEqual({ kind: "text", title: "Legacy?" });
  const answered = store.getById("req-222222" as never);
  expect(answered?.status).toBe("answered");
  expect(answered?.status === "answered" ? answered.answer : undefined).toEqual({ text: "kept inline" });

  const folded = fold(
    [
      {
        type: RequestCreated.name,
        data: { id: "req-333333", to: owner, question: "legacy.fold", input: { kind: "text", title: "Folded" } },
        actor: { kind: "host" },
      },
      {
        type: RequestAnswered.name,
        data: { id: "req-333333", answer: { text: "inline answer" } },
        actor: { kind: "host" },
      },
    ],
    undefined,
    undefined,
  );
  const foldedState = folded.get("req-333333" as never);
  expect(foldedState?.status).toBe("answered");
  expect(foldedState?.status === "answered" ? foldedState.answer : undefined).toEqual({ text: "inline answer" });
});

test("a large ids answer keeps no truncated ids and its stub names the full size and request.get hint", () => {
  const ids = Array.from({ length: 20_000 }, (_, index) => `opt-${String(index)}-${`x`.repeat(20)}`) as never[];
  const answer: Answer = { ids };
  const ref: ArtifactRef = {
    digest: `sha256:${"a".repeat(64)}`,
    size: 450_000,
    type: "application/json",
  };
  const stub = summarizeAnswer(answer, ref, "req-123456");
  expect("ids" in stub).toBe(false);
  expect("text" in stub).toBe(true);
  if ("text" in stub) {
    expect(stub.text).toContain(String(Buffer.byteLength(JSON.stringify(answer))));
    expect(stub.text).toContain('request.get "req-123456"');
    expect(stub.text).toContain('detail "full"');
    expect(stub.text).toContain(`<home>/artifacts/${ref.digest.slice("sha256:".length)}`);
    expect(stub.text.length).toBeLessThan(1024);
  }
});

test("large option ids with the same prefix keep distinct pointers instead of shortened ids", () => {
  const prefix = `option-${`x`.repeat(2_000)}`;
  const question = {
    kind: "choice" as const,
    title: "Pick one",
    options: [
      { id: `${prefix}-one` as never, label: "One", flavor: "plain" as const },
      { id: `${prefix}-two` as never, label: "Two", flavor: "plain" as const },
    ],
    allowOther: false,
  };
  const ref: ArtifactRef = {
    digest: `sha256:${"b".repeat(64)}`,
    size: 450_000,
    type: "application/json",
  };
  const stub = summarizeQuestion(question, ref, "req-654321");
  const [one, two] = stub.options;
  expect(one?.id).not.toBe(two?.id);
  for (const option of [one!, two!]) {
    expect(option.id.startsWith("option-")).toBe(false);
    expect(option.id).toContain(`<home>/artifacts/${ref.digest.slice("sha256:".length)}`);
    expect(option.id).toContain("bytes total");
    expect(option.id).toContain('request.get "req-654321"');
  }
});
