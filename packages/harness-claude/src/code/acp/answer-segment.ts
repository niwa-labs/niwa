/**
 * The last answer segment of a turn's text.
 *
 * A turn may say several things: what it says before a tool runs is not the answer, and the last
 * segment is. When the turn ended on a tool call, the segment before it is the answer. `starts`
 * holds where each segment begins in the text.
 */
export function finalSegmentOf(text: string, starts: readonly number[]): string {
  for (let index = starts.length - 1; index >= 0; index -= 1) {
    const start = starts[index];
    if (start === undefined) continue;
    const segment = text.slice(start).trim();
    if (segment !== "") return segment;
  }
  return text.trim();
}
