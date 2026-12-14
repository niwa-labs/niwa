import { displayWidth, escapeForTerminal } from "@niwa-labs/surface/encoders";

export const ink = {
  ice: "#93D2FF",
  sky: "#68C0FF",
  blue: "#3DAEFF",
  cyan: "#1CCDD2",
  violet: "#CBA6F7",
  bar: "#131B2B",
  selected: "#1A263C",
  edge: "#334866",
  ok: "#28C567",
  warn: "#FFC340",
  error: "#FF5E6C",
  text: "#E6EDF7",
  muted: "#94A3B8",
  dim: "#5B6B82",
};
export function depth(enabled: boolean, env = process.env) {
  if (!enabled || env.NO_COLOR !== undefined || env.TERM === "dumb") return 0;
  if (
    /truecolor|24bit/i.test(env.COLORTERM ?? "") ||
    /kitty|wezterm|ghostty|iterm|vscode|alacritty|direct|warp/i.test(env.TERM_PROGRAM + " " + env.TERM) ||
    env.WT_SESSION
  )
    return 24;
  return env.TERM?.includes("256color") ? 8 : 4;
}
const ansi = [
  "000000",
  "aa0000",
  "00aa00",
  "aa5500",
  "0000aa",
  "aa00aa",
  "00aaaa",
  "aaaaaa",
  "555555",
  "ff5555",
  "55ff55",
  "ffff55",
  "5555ff",
  "ff55ff",
  "55ffff",
  "ffffff",
];
const rgb = (hex: string) => hex.match(/[\da-f]{2}/gi)!.map((x) => parseInt(x, 16));
function colorCode(hex: string, bits: number, bg: boolean) {
  const values = rgb(hex);
  const channel = bg ? 48 : 38;
  if (bits === 24) return channel + ";2;" + values.join(";");
  if (bits === 8) {
    const [r = 0, g = 0, b = 0] = values.map((x) => Math.max(0, Math.round((x - 55) / 40)));
    return channel + ";5;" + (16 + 36 * r + 6 * g + b);
  }
  let best = 0,
    dist = Infinity;
  ansi.forEach((v, i) => {
    const d = rgb(v).reduce((sum, x, j) => sum + (values[j]! - x) ** 2, 0);
    if (d < dist) {
      best = i;
      dist = d;
    }
  });
  return String((bg ? 40 : 30) + (best >= 8 ? 60 : 0) + (best % 8));
}
export function palette(bits: number) {
  const cache = new Map<string, string>();
  function paint(text: string, fg = ink.text, bg?: string, bold = false) {
    if (!bits || !text) return text;
    const key = fg + bg + bold;
    let code = cache.get(key);
    if (!code) {
      code =
        "\x1b[" +
        (bold ? "1;" : "") +
        colorCode(fg, bits, false) +
        (bg ? ";" + colorCode(bg, bits, true) : "") +
        "m";
      cache.set(key, code);
    }
    return code + text + "\x1b[0m";
  }
  return paint;
}
export type Paint = ReturnType<typeof palette>;
export const clean = (s: string) => escapeForTerminal(s).replace(/niwa:\/\/[^\s]+/gi, "Cockpit");
const codes = /(\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07)/g;
export const width = (s: string) => displayWidth(s.replace(codes, ""));
const graphemes = new Intl.Segmenter();
const endLink = "\x1b]8;;\x07";
export function link(label: string, url?: string) {
  return url ? "\x1b]8;;" + url + "\x07" + label + endLink : label;
}
// Split only at grapheme boundaries. Close and reopen styles and links on each line.
export function wrap(s: string, w: number, firstOnly = false) {
  if (w <= 0) return [""];
  if (width(s) <= w) return [s];
  const lines: string[] = [];
  let row = "",
    style = "",
    href = "",
    n = 0;
  function flush() {
    lines.push(row + (href ? endLink : "") + (style ? "\x1b[0m" : ""));
    row = href + style;
    n = 0;
  }
  for (const token of s.split(codes)) {
    if (token.startsWith("\x1b")) {
      if (token[1] === "]") href = token === endLink ? "" : token;
      else style = token === "\x1b[0m" ? "" : token;
      row += token;
      continue;
    }
    for (const { segment } of graphemes.segment(token)) {
      const size = displayWidth(segment);
      if (n + size > w) {
        flush();
        if (firstOnly) return lines;
      }
      if (size <= w) {
        row += segment;
        n += size;
      }
    }
  }
  flush();
  return lines;
}
export const clip = (s: string, w: number) => wrap(s, w, true)[0]!;
export function pad(s: string, w: number, center = false) {
  const label = clip(s, w);
  const space = Math.max(0, w - width(label)),
    left = center ? Math.floor(space / 2) : 0;
  return " ".repeat(left) + label + " ".repeat(space - left);
}
export const spinner = (frame: number) => "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame % 10]!;
