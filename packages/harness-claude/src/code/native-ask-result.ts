function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSubsequentUserPrompt(record: Record<string, unknown>): boolean {
  if (record.type !== "user") return false;
  const message = record.message as { content?: unknown } | undefined;
  return (
    typeof message?.content === "string" ||
    (Array.isArray(message?.content) &&
      message.content.some((block: { type?: string }) => isPlainObject(block) && block.type === "text"))
  );
}

function structuredOutputOf(
  record: Record<string, unknown>,
): { readonly data: unknown; readonly toolUseId?: string } | undefined {
  if (record.type !== "attachment" || !isPlainObject(record.attachment)) return undefined;
  if (record.attachment.type !== "structured_output") return undefined;
  if (!Object.hasOwn(record.attachment, "data")) return undefined;
  const toolUseId = typeof record.attachment.toolUseID === "string" ? record.attachment.toolUseID : undefined;
  return { data: record.attachment.data, ...(toolUseId === undefined ? {} : { toolUseId }) };
}

function isSuccessfulToolResult(record: Record<string, unknown>, toolUseId: string | undefined): boolean {
  if (record.type !== "user") return false;
  const message = record.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return false;
  const blocks = message.content.filter(
    (block): block is Record<string, unknown> => isPlainObject(block) && block.type === "tool_result",
  );
  if (blocks.length === 0) return false;
  if (toolUseId === undefined) return blocks.every((block) => block.is_error !== true);
  const matching = blocks.filter((block) => block.tool_use_id === toolUseId);
  return matching.length === 1 && matching[0]?.is_error !== true;
}

/**
 * Find a completed answer descended from the exact user message. Supports both classic
 * `assistant` `end_turn` text replies and `outputFormat: { type: "json_schema" }`
 * `structured_output` attachments (either sibling to or chained after the `tool_result` carrier).
 * A missing, incomplete or ambiguous transcript cannot establish the outcome of a question.
 * Stop hooks that continue a completed model response are outside this recovery contract.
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
      if (!isPlainObject(record)) return undefined;
      records.push(record);
    }
  } catch {
    return undefined;
  }
  const prompts = records.filter(
    (record) => record.type === "user" && record.uuid === promptUuid && record.sessionId === sessionId,
  );
  if (prompts.length !== 1) return undefined;

  const byUuid = new Map<string, Record<string, unknown>>([[promptUuid, prompts[0]!]]);
  const descendants = new Set([promptUuid]);
  const seen = new Set([promptUuid]);
  const ordinaryChildOf = new Map<string, Record<string, unknown>>();
  const structuredChildOf = new Map<string, { readonly record: Record<string, unknown>; readonly toolUseId?: string }>();
  const answers: string[] = [];

  for (const record of records) {
    if (record === prompts[0]) continue;
    if (record.uuid === promptUuid) return undefined;
    if (typeof record.parentUuid !== "string" || !descendants.has(record.parentUuid)) continue;
    if (record.sessionId !== sessionId || typeof record.uuid !== "string" || seen.has(record.uuid)) return undefined;
    // A subsequent user question starts another turn and is outside this one.
    if (isSubsequentUserPrompt(record)) continue;

    if (record.type === "attachment" && isPlainObject(record.attachment) && record.attachment.type === "structured_output") {
      const structured = structuredOutputOf(record);
      if (structured === undefined) return undefined;
      if (structuredChildOf.has(record.parentUuid)) return undefined;
      structuredChildOf.set(record.parentUuid, {
        record,
        ...(structured.toolUseId === undefined ? {} : { toolUseId: structured.toolUseId }),
      });
      descendants.add(record.uuid);
      seen.add(record.uuid);
      byUuid.set(record.uuid, record);
      answers.push(JSON.stringify(structured.data));
      continue;
    }

    if (ordinaryChildOf.has(record.parentUuid)) return undefined;
    ordinaryChildOf.set(record.parentUuid, record);
    descendants.add(record.uuid);
    seen.add(record.uuid);
    byUuid.set(record.uuid, record);

    const message = record.message as { content?: unknown; stop_reason?: unknown } | undefined;
    if (record.type !== "assistant" || message?.stop_reason !== "end_turn") continue;
    if (!Array.isArray(message.content)) return undefined;
    const answer = message.content
      .filter((block: { type?: string; text?: unknown }) => block.type === "text" && typeof block.text === "string")
      .map((block: { text: string }) => block.text)
      .join("");
    if (!answer) return undefined;
    answers.push(answer);
  }

  for (const [parentUuid, { toolUseId }] of structuredChildOf) {
    const sibling = ordinaryChildOf.get(parentUuid);
    if (sibling !== undefined) {
      // Claude Code 2.1.321 writes the structured_output attachment as a sibling of the
      // StructuredOutput tool_result under the same assistant parentUuid. Any other sibling is a branch.
      if (!isSuccessfulToolResult(sibling, toolUseId)) return undefined;
    } else {
      // Newer CLIs chain the structured_output attachment directly after the tool_result carrier.
      const parent = byUuid.get(parentUuid);
      if (parent !== undefined && parent.type === "user" && !isSuccessfulToolResult(parent, toolUseId)) {
        return undefined;
      }
    }
  }

  return answers.length === 1 ? { stopReason: "end_turn", answer: answers[0]! } : undefined;
}
