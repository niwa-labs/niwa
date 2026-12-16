import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { linkedCheckoutReads } from "@niwa-labs/git";
import { admit, nono, sandbox } from "@niwa-labs/sandbox";
import type { PlanInput } from "@niwa-labs/sandbox";

const home = homedir();
assert.equal(home, process.cwd());
const root = join(home, ".codex");
const cwd = join(root, "worktrees/name/repo");
const sibling = join(root, "worktrees/other/repo");
const repo = join(home, "main");
const common = join(repo, ".git");
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: home });
  assert.equal(r.exitCode, 0, r.stderr.toString());
};
git("init", "-q", repo);
writeFileSync(join(repo, "source"), "hello\n");
git("-C", repo, "add", "source");
git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
mkdirSync(join(common, "info"), { recursive: true });
writeFileSync(join(common, "info/exclude"), "ignored-file\n");
for (const tree of [cwd, sibling]) git("-C", repo, "worktree", "add", "-q", "--detach", tree);
const dot = join(cwd, ".git");
const pointer = readFileSync(dot, "utf8");
const admin = pointer.slice(8).trim();
const boxes = sandbox();
boxes.install("codex", { write: [root] });
const adapter = nono({ platform: "darwin" });
const plan = (extra: Partial<PlanInput> = {}) => boxes.plan({
  cwd, defaults: { allow: ["project"] }, network: false,
  linkedProject: { owners: ["codex"], reads: linkedCheckoutReads }, ...extra,
});
const check = (extra: Partial<PlanInput> = {}) => admit(plan(extra), adapter, () => undefined);
const refused = (extra: Partial<PlanInput> = {}) => assert.throws(() => check(extra));
const { spec } = check();
assert.deepEqual(spec.write, [cwd]);
assert.deepEqual(spec.projectException, { root, cwd });
assert(spec.closed.includes(root));
assert(!spec.read.includes(common));
assert(!spec.read.includes(admin));
assert(!spec.read.includes(join(common, "worktrees")));
refused({ request: { only: [] } });
refused({ request: { only: [{ read: cwd }] } });
refused({ defaults: {}, request: { allow: ["project"] } });
refused({ request: { allow: [{ net: "example.org" }] } });
refused({ noProject: "implicit" });
refused({ linkedProject: { owners: ["other"], reads: linkedCheckoutReads } });
for (const path of [root, cwd, join(cwd, "source"), join(common, "objects")]) {
  refused({ closed: [{ path, from: "host" }] });
}
for (const path of [root, sibling, join(root, "worktrees")]) {
  refused({ reads: [{ path, from: "other" }] });
}
assert.throws(() => adapter.manifest({ ...spec, cwd: sibling }));
assert.throws(() => adapter.manifest({
  ...spec, closed: [home], projectException: { root: home, cwd },
}));
assert.throws(() => adapter.manifest({ ...spec, read: [...spec.read, sibling] }));
mkdirSync(join(cwd, "nested"));
refused({ cwd: join(cwd, "nested") });
refused({ cwd: cwd + "/nested/.." });
const alias = join(root, "worktrees/name/alias");
symlinkSync(cwd, alias);
refused({ cwd: alias });
const plain = join(root, "worktrees/name/plain");
mkdirSync(plain);
refused({ cwd: plain });

for (const bad of [readFileSync(join(sibling, ".git"), "utf8"), "gitdir: " + home, pointer.replace("/worktrees/", "/worktrees/../worktrees/")]) {
  writeFileSync(dot, bad);
  refused();
}
unlinkSync(dot);
symlinkSync(join(sibling, ".git"), dot);
refused();
unlinkSync(dot);
writeFileSync(dot, pointer);
const index = join(admin, "index");
const bytes = readFileSync(index);
unlinkSync(index);
symlinkSync(join(repo, "source"), index);
refused();
unlinkSync(index);
writeFileSync(index, bytes);
check();

if (process.platform === "darwin" && Bun.which("nono")) {
  for (const dir of [root, sibling, home, common, admin]) writeFileSync(join(dir, "canary"), "hidden");
  const config = join(common, "config");
  symlinkSync(join(root, "canary"), join(cwd, "escape"));
  const child = await adapter.launch({ ...spec, env: {
    HOME: home, PATH: "/opt/homebrew/bin:/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  } }, ["/bin/sh", "-ec", `
    grep hello source
    echo edited >> source
    touch ignored-file
    if git status --short | grep ignored-file; then exit 13; fi
    git status --short | grep ' M source'
    git diff | grep '^+edited'
    for file in "$@"; do
      if cat "$file" 2>/dev/null; then exit 10; fi
      if (echo leak >> "$file") 2>/dev/null; then exit 11; fi
    done
    if ls "$HOME/.codex" >/dev/null 2>&1; then exit 12; fi
    if (echo leak >> "$HOME/main/.git/config") 2>/dev/null; then exit 14; fi
  `, "probe", "escape", ...[root, sibling, home, common, admin].map(dir => join(dir, "canary"))]);
  const [status, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(status, 0, out + err);
  assert(!readFileSync(config, "utf8").includes("leak"));
}
