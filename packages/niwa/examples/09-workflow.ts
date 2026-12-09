// A workflow script. It is not run with `bun` directly: the workflow module runs it in a
// process of its own, `niwa.call(workflowStart, { file, args: { repos: [...] } })`.
//
// A workflow is a script made of steps. `ask()` starts a session and waits for one answer.
//
// On failure the run pauses with a choice: retry, skip, cancel. An agent may edit
// this file and restart the run with its id; calls that already finished return
// their results from the journal and are not repeated.

import type { ScriptApi } from "@niwa-labs/script";

// The names a script is given are globals of the process it runs in:
// they are declared here so the type checker knows them. In a script that `workflow.check` reads,
// `z` and the rest are declared for you and need no import.
declare const workflow: ScriptApi["workflow"];
declare const z: ScriptApi["z"];

// The script declares what it takes (`input`) and what it returns (`output`) as zod schemas: the
// host holds the arguments of a start to `input` before a run exists, and the result to `output`
// when the run ends. The function receives parsed `input` and the explicit `niwa` client, and its
// return is checked by the type checker against `output`.
export default workflow(
  {
    name: "research-and-merge",
    description: "Study several repositories in parallel and merge the findings.",
    input: z.object({ repos: z.array(z.string()) }),
    output: z.string(),
    // The plan of the script: niwa.phase(title) enters one, and a run shows which are done, current and ahead.
    phases: [{ title: "Study" }, { title: "Merge", detail: "one report from all of them" }],
  },
  async ({ repos }, niwa) => {
    niwa.phase("Study");
    const studied = await niwa.parallel(
      repos.map((repo) => () =>
        niwa.ask(
          {
            harness: "mcode-work",
            key: `study:${repo}`, // explicit step key so reordering does not rerun work
          },
          `Study how ${repo} is built. Answer with a short report.`,
        ),
      ),
    );
    const reports = studied.map((one) => one.answer);

    niwa.phase("Merge");
    const merged = await niwa.ask(
      { harness: "claude-personal", key: "merge" },
      `Merge these reports into one:\n${JSON.stringify(reports)}`,
    );
    return merged.answer;
  },
);

// The script may not read the clock or random numbers directly: `now()` and `random()` record them,
// and that is what makes the replay honest.
