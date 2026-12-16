import { EventEmitter } from "node:events";

/** Bounded text buffer that also broadcasts every appended chunk ("data" event). */
export class OutputLog extends EventEmitter {
  private chunks: string[] = [];
  private size = 0;

  constructor(private readonly max = 1024 * 1024) {
    super();
    this.setMaxListeners(0);
  }

  push(s: string): void {
    if (!s) return;
    this.chunks.push(s);
    this.size += s.length;
    while (this.size > this.max && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
    this.emit("data", s);
  }

  text(): string {
    return this.chunks.join("");
  }

  /** Last non-empty line — the best guess at why a process just died. */
  lastLine(): string {
    const lines = this.text().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim();
      // MulVCM's own notes ("[mulvcm 12:00:00] $ cmd", "connected", "error: …") are not
      // what the process said; jobs still write the bare "[mulvcm] " form
      if (l && !/^\[mulvcm( \d\d:\d\d:\d\d)?\] /.test(l)) return l.slice(0, 300);
    }
    return "";
  }

  endsWithNewline(): boolean {
    const last = this.chunks[this.chunks.length - 1];
    return !last || last.endsWith("\n");
  }
}
