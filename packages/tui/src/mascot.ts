import { ink, type Paint } from "./style.ts";
// Trait order and hash match Swarm Studio ui/mascot.ts.
type MemberView = { state: string; wait?: { kind: string } | null };

const bodies = ["bean", "bot", "owl", "cat", "mushroom", "star", "acorn"] as const;
const colors = ["#68e1ef", "#87e8ae", "#ffcb69", "#c2a6ff", "#ff9988", "#87bcff"] as const;
const eyes = ["sparkle", "sleepy", "happy", "wide", "focused"] as const;

export function mascot(mission: string, name: string, role: string) {
  let seed = 2166136261;
  for (const c of JSON.stringify([mission, name, role])) {
    seed = Math.imul(seed ^ c.codePointAt(0)!, 16777619);
  }
  // Avalanche before drawing independent traits, especially for numbered siblings.
  seed = Math.imul(seed ^ (seed >>> 16), 0x7feb352d);
  seed = Math.imul(seed ^ (seed >>> 15), 0x846ca68b);
  seed = (seed ^ (seed >>> 16)) >>> 0;
  return {
    seed,
    body: bodies[seed % bodies.length]!,
    color: colors[(seed >>> 6) % colors.length]!,
    eyes: eyes[(seed >>> 10) % eyes.length]!,
    tuft: (seed >>> 14) % 3,
    smile: (seed >>> 18) % 3,
    phase: (seed >>> 24) % 5,
  };
}

const actions = {
  read: "read grep glob search find list web fetch inspect",
  edit: "write edit patch create delete",
  run: "run bash shell exec build cargo bun test lean check",
  board: "post message send decision capture",
};
export type Mood =
  | keyof typeof actions
  | "speaking"
  | "thinking"
  | "waiting"
  | "operation-wait"
  | "blocked"
  | "done"
  | "killed";

export function toolMood(tool: string): Mood {
  const words = tool
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z]+/);
  for (const word of words) {
    for (const key of Object.keys(actions) as (keyof typeof actions)[]) {
      if (actions[key].split(" ").includes(word)) return key;
    }
  }
  return "thinking";
}

export function memberMood(member: Pick<MemberView, "state" | "wait">, tool = "", speaking = false): Mood {
  if (member.state === "retiring" || member.state === "killed") return "killed";
  if (member.state === "operation-wait" || member.wait?.kind === "operation-wait") return "operation-wait";
  if (member.state === "blocked") return "blocked";
  if (member.state === "stopped") return "done";
  if (member.state !== "working") return "waiting";
  return tool ? toolMood(tool) : speaking ? "speaking" : "thinking";
}

// Each bit is one pixel. A spare scanline lets the whole sprite hop by half a cell.
const shapes = {
  bean: [0x078, 0x0fc, 0x1fe, 0x1fe, 0x3ff, 0x1fe, 0x0fc, 0x0cc],
  bot: [0x030, 0x1fe, 0x1fe, 0x3ff, 0x3ff, 0x1fe, 0x078, 0x0cc],
  owl: [0x102, 0x1fe, 0x3ff, 0x3ff, 0x3ff, 0x1fe, 0x0fc, 0x048],
  cat: [0x084, 0x1ce, 0x1fe, 0x1fe, 0x1fe, 0x1ff, 0x0ff, 0x0cc],
  mushroom: [0x078, 0x1fe, 0x3ff, 0x3ff, 0x0fc, 0x0fc, 0x0fc, 0x078],
  star: [0x030, 0x078, 0x0fc, 0x3ff, 0x1fe, 0x0fc, 0x1fe, 0x186],
  acorn: [0x010, 0x0fc, 0x1fe, 0x3ff, 0x1fe, 0x1fe, 0x0fc, 0x030],
};
export function sprite(t: ReturnType<typeof mascot>, mood: Mood, frame: number, paint: Paint) {
  const phase = frame + t.phase * 3,
    idle = ["waiting", "operation-wait", "killed"].includes(mood);
  const hop = !idle && phase % 12 < 4 ? 0 : 1;
  const blink = phase % 23 === 0 || mood === "killed";
  const fill = t.body === "mushroom" ? "#ffeac9" : t.color;
  const shadow = "#455782",
    dark = "#131B2B";
  const pixels = Array.from({ length: 10 }, () => Array<string>(10).fill(""));
  shapes[t.body].forEach((bits, y) => {
    for (let x = 0; x < 10; x++)
      if (bits & (512 >> x)) {
        const cap = (t.body === "mushroom" && y < 4) || (t.body === "acorn" && y < 3);
        pixels[y + hop]![x] = cap
          ? (x + y * 3) % 5 === 0
            ? ink.text
            : t.body === "acorn"
              ? shadow
              : t.color
          : y === 7 || x === 8
            ? shadow
            : y === 1 && x === 3
              ? ink.text
              : fill;
      }
  });
  if (t.body === "bean" || t.body === "bot") pixels[hop]![3 + t.tuft] = ink.warn;
  for (const x of [3, 6]) {
    pixels[hop + 4]![x] = dark;
    if (blink || t.eyes === "sleepy" || t.eyes === "happy") pixels[hop + 4]![x === 3 ? 2 : 7] = dark;
    else {
      pixels[hop + 3]![x] = t.eyes === "sparkle" ? ink.text : dark;
      if (t.eyes === "wide") pixels[hop + 4]![x === 3 ? 2 : 7] = ink.text;
      if (t.eyes === "focused") pixels[hop + 3]![x === 3 ? 2 : 7] = dark;
    }
    if (t.eyes === "happy" && !blink) pixels[hop + 3]![x] = dark;
  }
  pixels[hop + 5]![4] = t.body === "owl" ? ink.warn : dark;
  if (t.smile || mood === "speaking") pixels[hop + 5]![5] = dark;
  if (mood === "speaking" && phase % 2) pixels[hop + 6]![4] = dark;
  const mono = paint("x", dark) === "x";
  const rows: string[] = [];
  for (let y = 0; y < 10; y += 2) {
    let line = "";
    for (let x = 0; x < 10; x++) {
      const a = pixels[y]![x]!,
        b = pixels[y + 1]![x]!;
      if (mono && (a === dark || b === dark)) line += a === dark && b === dark ? " " : a === dark ? "▄" : "▀";
      else line += a === b ? (a ? paint("█", a) : " ") : a ? paint("▀", a, b || undefined) : paint("▄", b);
    }
    rows.push(line);
  }
  const mark =
    mood === "blocked"
      ? "!"
      : mood === "done"
        ? "✦"
        : mood === "killed"
          ? "×"
          : idle
            ? "zZ"
            : phase % 4 < 2
              ? "✧"
              : "✦";
  return rows.map(
    (row, i) =>
      row +
      (i === Number(phase % 8 >= 4)
        ? paint(mark.padEnd(2), mood === "blocked" ? ink.error : idle ? ink.muted : ink.warn)
        : "  "),
  );
}
