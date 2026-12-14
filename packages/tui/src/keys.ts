const sequences: Record<string, string> = {
  "\x1b[A": "up",
  "\x1b[B": "down",
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1b[Z": "previous",
  "\x1b[C": "right",
  "\x1b[D": "left",
};
const special: Record<string, string> = {
  "\r": "enter",
  "\n": "enter",
  "\x03": "interrupt",
  "\t": "next",
  "\x7f": "erase",
  "\b": "erase",
};
export class Keys {
  private pending = "";
  private timeout?: ReturnType<typeof setTimeout>;
  constructor(private emit: (key: string) => void) {}
  close() {
    clearTimeout(this.timeout);
  }
  feed(chunk: string) {
    this.close();
    this.pending += chunk;
    while (this.pending) {
      if (this.pending[0] === "\x1b") {
        const found = Object.keys(sequences).find((s) => this.pending.startsWith(s));
        if (found) {
          this.pending = this.pending.slice(found.length);
          this.emit(sequences[found]!);
          continue;
        }
        if (Object.keys(sequences).some((s) => s.startsWith(this.pending))) {
          this.timeout = setTimeout(() => {
            this.pending = "";
            this.emit("escape");
          }, 40);
          return;
        }
        this.pending = this.pending.replace(/^\x1b(?:\[[0-9;?]*[A-Za-z~])?/, "");
        this.emit("escape");
        continue;
      }
      const char = String.fromCodePoint(this.pending.codePointAt(0)!);
      this.pending = this.pending.slice(char.length);
      if (special[char] || char >= " ") this.emit(special[char] ?? char);
    }
  }
}
