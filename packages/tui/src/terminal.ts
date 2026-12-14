import { Keys } from "./keys.ts";
import { StringDecoder } from "node:string_decoder";
export function frameWrite(body: string) {
  return "\x1b[?2026h\x1b[H" + body.replaceAll("\r\n", "\x1b[K\r\n") + "\x1b[J\x1b[?2026l";
}
export function terminal(input = process.stdin, output = process.stdout, signals: NodeJS.Process = process) {
  return (onKey: (key: string) => void, redraw: () => void, exit: (code: number) => void) => {
    const raw = input.isRaw ?? false;
    const paused = input.isPaused();
    const decoder = new StringDecoder("utf8");
    let done = false;
    const keys = new Keys((key) => {
      if (!done) key === "interrupt" ? finish(130) : onKey(key);
    });
    function data(chunk: Buffer | string) {
      keys.feed(typeof chunk === "string" ? chunk : decoder.write(chunk));
    }
    function finish(code: number) {
      if (done) return;
      try {
        restore();
      } finally {
        exit(code);
      }
    }
    const term = () => finish(143),
      hangup = () => finish(129),
      interrupt = () => finish(130),
      error = () => finish(1),
      end = () => finish(0);
    function restore() {
      if (done) return;
      done = true;
      keys.close();
      input.off("data", data);
      input.off("end", end);
      input.off("error", error);
      output.off("resize", redraw);
      output.off("error", error);
      signals.off("SIGTERM", term);
      signals.off("SIGHUP", hangup);
      signals.off("SIGINT", interrupt);
      signals.off("exit", restore);
      signals.off("uncaughtExceptionMonitor", restore);
      try {
        input.setRawMode(raw);
      } finally {
        try {
          if (paused || !raw) input.pause();
        } finally {
          output.write("\x1b[?1006l\x1b[?1000l\x1b[?2026l\x1b[0m\x1b[?25h\x1b[?1049l");
        }
      }
    }
    try {
      signals.on("SIGTERM", term);
      signals.on("SIGHUP", hangup);
      signals.on("SIGINT", interrupt);
      signals.on("exit", restore);
      signals.on("uncaughtExceptionMonitor", restore);
      input.on("error", error);
      input.on("end", end);
      output.on("error", error);
      output.on("resize", redraw);
      input.setRawMode(true);
      output.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
      input.on("data", data);
      input.resume();
    } catch (e) {
      restore();
      throw e;
    }
    return { restore, finish };
  };
}
