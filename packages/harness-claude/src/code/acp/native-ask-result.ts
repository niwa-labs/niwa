/**
 * Find a completed answer descended from the exact user message. A missing, incomplete or
 * ambiguous transcript cannot establish the outcome of a question. Stop hooks that continue a
 * completed model response are outside this recovery contract.
 */
export function nativeAskResult(
  text: string,
  sessionId: string,
  promptUuid: string,
): { stopReason: "end_turn"; answer: string } | undefined {
  if (!text.endsWith("\n")) return undefined;
  const records: Record<string, unknown>[] = [];
  try {
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const record: unknown = JSON.parse(line);
      if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
      records.push(record as Record<string, unknown>);
    }
  } catch {
    return undefined;
  }
  const prompts = records.filter((record) =>
    record.type === "user" && record.uuid === promptUuid && record.sessionId === sessionId,
  );
  if (prompts.length !== 1) return undefined;
  const descendants = new Set([promptUuid]);
  const seen = new Set([promptUuid]);
  const children = new Map<string, number>();
  const answers: string[] = [];
  for (const record of records) {
    if (record === prompts[0]) continue;
    if (record.uuid === promptUuid) return undefined;
    if (typeof record.parentUuid !== "string" || !descendants.has(record.parentUuid)) continue;
    if (record.sessionId !== sessionId || typeof record.uuid !== "string" || seen.has(record.uuid)) return undefined;
    // A subsequent user question starts another turn and is outside this one.
    const message = record.message as { content?: unknown; stop_reason?: unknown } | undefined;
    if (record.type === "user" && (
      typeof message?.content === "string" ||
      (Array.isArray(message?.content) && message.content.some((block: { type?: string }) => block.type === "text"))
    )) continue;
    const count = (children.get(record.parentUuid) ?? 0) + 1;
    children.set(record.parentUuid, count);
    if (count > 1) return undefined;
    descendants.add(record.uuid);
    seen.add(record.uuid);
    if (record.type !== "assistant" || message?.stop_reason !== "end_turn") continue;
    if (!Array.isArray(message.content)) return undefined;
    const answer = message.content
      .filter((block: { type?: string; text?: unknown }) => block.type === "text" && typeof block.text === "string")
      .map((block: { text: string }) => block.text)
      .join("");
    if (!answer) return undefined;
    answers.push(answer);
  }
  return answers.length === 1 ? { stopReason: "end_turn", answer: answers[0]! } : undefined;
}
