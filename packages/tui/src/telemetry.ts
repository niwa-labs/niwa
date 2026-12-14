import type { LiteClient } from "@niwa-labs/client/lite";
import type { ResolvedScope } from "@niwa-labs/surface";
import { endpointUrl } from "./actions.ts";
import { memberMood, type Mood } from "./mascot.ts";

export interface Lane {
  id: string;
  cap?: number;
  active: number;
  gate: string;
  untilMs?: number;
  queued?: number;
}
export interface Agent {
  id: string;
  name: string;
  role: string;
  mood: Mood;
  speech?: string;
  session?: string;
  state?: string;
}
interface Member {
  id: string;
  name: string;
  role: string;
  state: string;
  session?: string;
  activeTool?: string | { name?: string; tool?: string };
  currentActivity?: string;
  wait?: { kind: string };
}
interface Post {
  author: string;
  preview: string;
  created: number;
  seq: number;
}
export interface Metrics {
  criticalSteps: number;
  totalWork: number;
  toolCalls: number;
  parallelism: number | null;
  unit: string;
  acceptedNodes: number;
  requiredNodes: number;
  lanes: {
    title: string;
    earliestStart: number;
    earliestFinish: number;
    onCriticalPath: boolean;
    state: string;
  }[];
  bottlenecks: { title: string }[];
}
interface Mission {
  mission: string;
  title: string;
}
interface Snapshot {
  metrics: Metrics;
  boardSeq: number;
}
interface Session {
  id?: string;
  ref: string;
  state: string;
  title?: string;
}
export interface Telemetry {
  host?: { seq: number; uptimeMs: number; pluginCount: number };
  summary?: { activeFinite: number; capFinite: number; coolingAccounts: number; queued?: number };
  pools?: (Lane & { lanes: Lane[] })[];
  missions?: Mission[];
  mission?: Mission;
  metrics?: Metrics;
  agents?: Agent[];
  posts?: Post[];
  target?: string;
  url?: string;
}
export async function readTelemetry(
  client: LiteClient,
  scope: ResolvedScope,
  stage: boolean,
  selected?: string,
  target?: string,
  home = ".",
): Promise<Telemetry> {
  async function read<T>(action: string, input: object = {}) {
    try {
      return await client.call<T>(action, input);
    } catch {
      return undefined;
    }
  }
  const [host, summary, pools, endpoint, list] = await Promise.all([
    read<Telemetry["host"]>("niwa.host.status"),
    read<Telemetry["summary"]>("session.pool.summary"),
    read<{ items: Telemetry["pools"] }>("session.pool.list", { limit: 100 }),
    endpointUrl(client, home, target).catch(() => undefined),
    stage && scope.kind !== "empty"
      ? read<{ items: Mission[] }>("swarm.list", {
          states: ["creating", "running", "paused", "draining"],
          projectId: scope.root,
        })
      : undefined,
  ]);
  const url = endpoint?.href;
  const missions =
    scope.kind === "session" || scope.kind === "run"
      ? list?.items?.filter((m) => m.mission === selected)
      : list?.items;
  const mission = missions?.find((m) => m.mission === selected) ?? missions?.[0];
  const base = { host, target, summary, pools: pools?.items, url, mission, missions };
  if (!stage || scope.kind === "empty") return base;
  if (!mission) {
    const page = await read<{ sessions: Session[] }>("session.list", {
      cwd: scope.worktree ?? scope.rootPath ?? scope.cwd,
      includeUsage: false,
    });
    const agents = page?.sessions
      ?.filter(
        (s) => (s.state === "running" || s.state === "idle") && (!scope.session || scope.session === s.id),
      )
      .map((s): Agent => ({
        id: s.id ?? s.ref,
        name: s.title || s.ref.split(" ")[0]!,
        role: s.ref.split(" ")[0]!,
        mood: "waiting",
        state: s.state,
      }));
    return { ...base, agents };
  }
  const input = { mission: mission.mission };
  const [snapshot, roster] = await Promise.all([
    read<Snapshot>("swarm.snapshot", input),
    read<{ roster: Member[] }>("swarm.read", { ...input, status: true }),
  ]);
  const board = snapshot?.boardSeq
    ? await read<{ items: Post[] }>("swarm.read", {
        ...input,
        channel: "*",
        since: Math.max(0, snapshot.boardSeq - 12),
        limit: 12,
      })
    : undefined;
  const posts = board?.items?.slice().reverse();
  const agents = roster?.roster?.map((m): Agent => {
    const tool = typeof m.activeTool === "string" ? m.activeTool : (m.activeTool?.name ?? m.activeTool?.tool);
    const post = posts?.find(
      (p) => (p.author === m.name || p.author === m.id) && Date.now() - p.created < 30000,
    );
    const speech = m.state === "working" ? tool || m.currentActivity || post?.preview : undefined;
    return {
      id: m.id,
      name: m.name,
      role: m.role,
      session: m.session,
      state: m.state,
      speech,
      mood: memberMood(m, tool, !!speech),
    };
  });
  return { ...base, metrics: snapshot?.metrics, agents, posts };
}

export function previewStage(frame: number): Telemetry {
  const moods: Mood[] = ["run", "edit", "speaking", "blocked", "done", "waiting"];
  const agents = ["Rin", "Yuki", "Kai", "Kyo", "Mio", "Yuna"].map((name, i) => ({
    id: name,
    name,
    role: "worker",
    mood: moods[i]!,
    speech: ["cargo test", "patch", "Готово!", "Лимит", "", ""][i],
  }));
  return {
    mission: { mission: "demo", title: "ДЕМО  /  Орбита" },
    agents,
    metrics: {
      unit: "rounds",
      criticalSteps: 14,
      totalWork: 38,
      parallelism: 2.71,
      toolCalls: 82 + Math.floor(frame / 10),
      acceptedNodes: 3,
      requiredNodes: 6,
      bottlenecks: [{ title: "Сборка" }],
      lanes: agents.map((a, i) => ({
        title: a.name,
        earliestStart: [0, 0, 3, 7, 9, 12][i]!,
        earliestFinish: [3, 7, 6, 12, 11, 14][i]!,
        state: i === 4 ? "accepted" : "running",
        onCriticalPath: [1, 3, 5].includes(i),
      })),
    },
    posts: [
      { seq: 42, author: "Kai", preview: "Проверки завершены", created: 0 },
      { seq: 41, author: "Rin", preview: "Запускаю тесты", created: 0 },
    ],
  };
}
