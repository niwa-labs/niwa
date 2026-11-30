/**
 * Prompt tier helpers for preserving prompt-cache prefixes across harnesses.
 *
 * `constant` and `stable` sections form the cacheable prefix (constant first, then stable);
 * `volatile` sections carry per-turn input.
 */

import type { Prompt, PromptSection } from "./control.ts";

export interface SplitPrompt {
  /** Cacheable prefix: non-empty `constant` sections followed by `stable` sections, joined by `\n\n`. */
  readonly system: string;
  /** Per-turn text: non-empty `volatile` sections, joined by `\n\n`. */
  readonly turn: string;
  readonly constant: readonly PromptSection[];
  readonly stable: readonly PromptSection[];
  readonly volatile: readonly PromptSection[];
}

export interface FlattenPromptOptions {
  /** Separator between non-empty sections. Default: `"\n\n"`. */
  readonly separator?: string;
  /**
   * Keep the caller's raw section order instead of ordering `constant` → `stable` → `volatile`.
   * Default: `false` (cache-preserving tier order).
   */
  readonly preserveOrder?: boolean;
}

/**
 * Separate a structured `Prompt` into its cacheable `constant`/`stable` prefix (`system`) and its
 * `volatile` turn text (`turn`), preserving relative order within each tier.
 */
export function splitPromptByTier(prompt: Prompt): SplitPrompt {
  const constant: PromptSection[] = [];
  const stable: PromptSection[] = [];
  const volatile: PromptSection[] = [];
  for (const section of prompt.sections) {
    if (section.tier === "constant") constant.push(section);
    else if (section.tier === "stable") stable.push(section);
    else volatile.push(section);
  }
  const join = (sections: readonly PromptSection[]): string =>
    sections
      .map((section) => section.text)
      .filter((text) => text !== "")
      .join("\n\n");
  return {
    system: join([...constant, ...stable]),
    turn: join(volatile),
    constant,
    stable,
    volatile,
  };
}

/**
 * Flatten a structured `Prompt` into a single string.
 *
 * By default orders `constant`, then `stable`, then `volatile` so flat-text harnesses still keep
 * cacheable sections at the front. Pass `{ preserveOrder: true }` to keep raw section order.
 */
export function flattenPrompt(prompt: Prompt, options: FlattenPromptOptions = {}): string {
  const separator = options.separator ?? "\n\n";
  if (options.preserveOrder === true) {
    return prompt.sections
      .map((section) => section.text)
      .filter((text) => text !== "")
      .join(separator);
  }
  const { constant, stable, volatile } = splitPromptByTier(prompt);
  return [...constant, ...stable, ...volatile]
    .map((section) => section.text)
    .filter((text) => text !== "")
    .join(separator);
}
