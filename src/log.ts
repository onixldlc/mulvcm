import { EventEmitter } from "node:events";

/** Bounded text buffer that also broadcasts every appended chunk ("data" event). */
export class OutputLog extends EventEmitter {
  private chunks: string[] = [];
  private size = 0;

  constructor(private readonly max = 256 * 1024) {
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

  endsWithNewline(): boolean {
    const last = this.chunks[this.chunks.length - 1];
    return !last || last.endsWith("\n");
  }
}
