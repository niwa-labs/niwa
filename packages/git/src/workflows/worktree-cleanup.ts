// The cleanup of old worktrees, a built-in workflow of the git module: every day, on
// the timer the module offers, it lists the worktrees and removes the ones older than the days of `git({ cleanup })`
// that are clean and have no commit their base lacks. A dirty or unmerged worktree is never
// touched; removing it is the owner's (`git.worktree.remove` with `force`).
//
// The workflow module registers and installs it when the host starts; its runs hold `uses` and nothing more.

import type { ScriptApi } from "@niwa-labs/script";

declare const workflow: ScriptApi["workflow"];
declare const z: ScriptApi["z"];

/** One worktree as `git.worktree.list` shows it. */
interface Listed {
  id: string;
  state: "ok" | "missing" | "orphan";
  ageDays?: number;
  dirty?: boolean;
  aheadOfBase?: number;
  pinned?: boolean;
}

export default workflow(
  {
    on: [{ type: "timer.fired", filter: { timer: "git-worktree-cleanup" } }],
    uses: ["git.cleanup.config", "git.worktree.list", "git.worktree.remove"],
    output: z.array(z.string()),
  },
  async (_trigger, niwa) => {
    const { days } = await niwa.git.cleanup.config({}, { key: "config" });
    const items: Listed[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page += 1) {
      const response = (await niwa.git.worktree.list(
        cursor === undefined ? { limit: 100 } : { limit: 100, cursor },
        { key: page === 0 ? "list" : `list-${String(page)}` },
      )) as { items: Listed[]; nextCursor?: string };
      items.push(...response.items);
      if (response.nextCursor === undefined) break;
      cursor = response.nextCursor;
    }
    const old = items.filter(
      (item) =>
        item.state === "ok" &&
        item.pinned !== true &&
        (item.ageDays ?? 0) >= days &&
        item.dirty === false &&
        item.aheadOfBase === 0,
    );
    const removed: string[] = [];
    for (const item of old) {
      // Removed without force: one that changed or was pinned since the list is refused, and kept.
      try {
        await niwa.git.worktree.remove({ id: item.id }, { key: `remove-${item.id}` });
        removed.push(item.id);
      } catch (error) {
        // A refusal keeps it: it is pinned or not clean any more. Anything else is a failure.
        if (!(error instanceof Error) || error.name !== "WorktreeRefusal") throw error;
      }
    }
    return removed;
  },
);
