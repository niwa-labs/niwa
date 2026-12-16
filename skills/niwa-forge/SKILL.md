---
name: niwa-forge
description: >-
  Watch repositories and manage pull requests (merge requests), CI checks, pipelines, jobs, job
  logs, and review discussion threads on GitLab and configured GitHub servers through Niwa's forge
  plugin (forge.repo.*, forge.pr.*, forge.checks.read, forge.pipeline.*, forge.job.*,
  forge.comment.*). Activate whenever forge.* actions are needed or when inspecting, opening,
  reviewing, testing, or landing PRs/MRs and CI pipelines through Niwa.
license: MIT
metadata:
  version: "0.9.0"
  category: developer-tools
---

# niwa-forge

The `forge` plugin exposes repository polling, pull requests (GitLab MRs), CI checks, pipelines,
jobs, logs, and review threads under typed `forge.*` actions.

- **Repository shape & grant targets:** Pass repositories as `repo: { host, path }` (e.g.
  `{ host: "gitlab.example.com", path: "team/app" }`). Grant masks scope reads and repo polling to
  `<host>/<path>`, PR and comment writes to `<host>/<path>/pr/<number>` (or `new`), and
  irreversible pipeline/job/merge controls to `<host>/<path>/ref/<ref>` or
  `<host>/<path>/pr/<number>`.
- **Server kinds & secrets:** Configured servers default to `kind: "gitlab"` (full `forge.*` action
  suite) and also support `kind: "github"` (repository lookup and release/PR readers). Server
  tokens are resolved internally from host secrets (`secret("NAME")`) and never appear in inputs or
  logs.

## Watch and sync repositories (`forge.repo.*`)

- **`forge.repo.watch`** (`{ repo }`): starts polling a repository and journaling pushes, PRs/MRs,
  pipelines, jobs, and checks (`forge.repo.unwatch` `{ repo }` stops polling while preserving
  recorded history).
- **`forge.repo.list`** (`{ prefix?, limit?, cursor? }`, default `limit: 20`): lists watched
  repositories (`{ host, path, projectId }`).
- **`forge.repo.status`** (`{ repo?, limit?, cursor? }`, default `limit: 20`): inspects poller
  health (`lastPassAt`, `lastOkAt`, `lastError`, `eventsMissed`).
- **`forge.repo.sync`** (`{ repo }`): polls a watched repository immediately and returns
  `{ written }`.

## Pull requests and CI checks (`forge.pr.*`, `forge.checks.read`)

- **List observed PRs (`forge.pr.list`):**
  `{ repo?, state?, allStates?, includePipelines?, limit?, cursor? }` (newest changed first).
  - Defaults to `state: "open"` with `includePipelines: false` and `limit: 10`.
  - Pass `state: "merged" | "closed"` or `allStates: true` (never combine `state` with
    `allStates: true`), and `includePipelines: true` to attach recent head pipelines and
    `pipelinesTotal`.
- **Read live PR state (`forge.pr.read`):** `{ repo, number, landing? }` fetches live server fields
  (`state`, `title`, `branch`, `base`, `head`, `draft`, `autoMerge`, `mergeSha?`, `webUrl?`). Pass
  `landing: true` to include `targetSha`, `conditionalMerge`, and MR head/merge-result pipelines.
- **Read aggregate checks (`forge.checks.read`):** `{ repo, number }` returns
  `{ pr, head, state: "none" | "pending" | "green" | "red", pipeline? }`.
- **Open, update, retarget, or close:**
  - `forge.pr.ensure` (`{ repo, branch, base, title, description?, draft?, number? }`): opens or
    updates a PR (reopening a closed PR when `number` is supplied), returning
    `{ pr, created, head }`.
  - `forge.pr.retarget` (`{ repo, number, base }`): changes the target base branch.
  - `forge.pr.close` (`{ repo, number }`): closes a PR without merging.
- **Merge safely (`forge.pr.merge`, irreversible):**
  `{ repo, number, expectHead, expectTarget?, method: "merge" | "squash" | "rebase", when?: "now" | "pipeline" | "train" }`.
  - Always read `head` via `forge.pr.read` first and pass it as `expectHead` so the server refuses
    the merge if new commits landed. Because `forge.pr.merge` is `do-not-repeat`, re-read the PR
    before retrying after an interrupted call.
  - Returns `outcome`: `"merged"` (`sha`), `"queued"` or `"armed"` (`externalId`, `cancel`), or
    `"refused"` (`why`).
  - Server-armed auto-merges and merge trains continue outside Niwa holds: inspect them via
    `forge.pr.merge.pending` (`{ repo?, limit?, cursor? }`, default `limit: 20`) and disarm via
    `forge.pr.merge.cancel` (`{ repo, number }`).

## Pipelines, jobs, and logs (`forge.pipeline.*`, `forge.job.*`)

- **Read pipelines (`forge.pipeline.read`):**
  `{ repo, pipeline?, sha?, kind?, state?, limit?, cursor? }` (default `limit: 10`; `kind`:
  `"head" | "merge-result" | "train" | "branch" | "tag" | "schedule"`).
- **Control pipelines (irreversible, scoped to `ref`):**
  - `forge.pipeline.trigger` (`{ repo, ref, variables? }`): starts a pipeline on branch/tag `ref`
    (`variables` values accept strings or `{ secret: "SECRET_NAME" }`).
  - `forge.pipeline.retry` / `forge.pipeline.cancel` (`{ repo, ref, pipeline }`): retries failed
    jobs or cancels running jobs.
- **Read & control jobs:**
  - `forge.job.read` (`{ repo, pipeline?, job?, stage?, state?, limit?, cursor? }`, default
    `limit: 10`): lists jobs in a pipeline (filter by `stage` or `state`, e.g. `"failed"`) or reads
    one `job`.
  - `forge.job.retry`, `forge.job.cancel`, and `forge.job.run` (`{ repo, ref, job }`,
    irreversible): retry, cancel, or start a `manual: true` job on `ref`.
- **Tail and page job logs (`forge.job.log`):**
  `{ repo, job, bytes?, beforeBytes?, lines?, query?, stripAnsi? }`.
  - Defaults to the last `4096` UTF-8 bytes (4 KiB tail, max `65536`) with ANSI escapes stripped
    (`stripAnsi: true`).
  - Filter matching lines with `query` (literal substring) or cap output to the last `lines` lines
    (`1`–`500`) within the byte window.
  - Returns `{ job, log, startByte, endByte, size, truncated?, earlierCall? }`. When
    `startByte > 0`, pass `beforeBytes: earlierCall.beforeBytes` to page backward through earlier
    log chunks.

## Review discussions and comments (`forge.comment.*`)

- **Read discussions (`forge.comment.read`):**
  `{ repo, number, unresolvedOnly?, includeSystem?, author?, comment?, detail?, offsetBytes?, maxBytes?, limit?, cursor? }`
  (default `limit: 20`).
  - Defaults to `detail: "summary"` previews and excludes system activity notes
    (`includeSystem: false`).
  - Pass `unresolvedOnly: true` for open resolvable threads, `includeSystem: true` for system
    notes, `author` to filter by username, or `detail: "full"` for untruncated bodies.
  - Pass `comment: <id>` to read a single comment in full; if oversized, slice it in UTF-8 chunks
    with `comment` + `offsetBytes` + `maxBytes` (`1024`–`65536`; `offsetBytes` requires `comment`).
- **Write & resolve comments:**
  - `forge.comment.create` (`{ repo, number, body }`): posts a new top-level discussion comment.
  - `forge.comment.reply` (`{ repo, number, discussion, body }`): replies to an existing
    `discussion` thread id from `forge.comment.read`.
  - `forge.comment.resolve` (`{ repo, number, discussion, resolved? }`): resolves
    (`resolved: true`, default) or reopens (`resolved: false`) a thread.

## Workflow script helpers

Inside `niwa-workflows` scripts, `@niwa-labs/niwa-forge/flow` provides replay-safe helpers
(`untilPipeline`, `land`, `untilHeadMoved`, `untilPrEnded`) built on `forge.*` actions and journal
waits.
