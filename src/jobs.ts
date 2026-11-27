import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { OutputLog } from "./log.js";
import { quoteArg } from "./util.js";

export interface JobInfo {
  id: string;
  title: string;
  cmd: string[];
  cwd: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  running: boolean;
}

export interface JobOptions {
  /** extra environment for the command */
  env?: Record<string, string>;
  /** lines shown in the log before the command line */
  notes?: string[];
}

/** One-shot command (compose up, docker build, ...) with streamed output. */
export class Job extends EventEmitter {
  readonly id = randomUUID().slice(0, 8);
  readonly log = new OutputLog(512 * 1024);
  readonly startedAt = Date.now();
  endedAt: number | null = null;
  exitCode: number | null = null;
  private readonly child: ChildProcess;

  constructor(readonly title: string, readonly cmd: string[], readonly cwd: string, opts: JobOptions = {}) {
    super();
    for (const n of opts.notes ?? []) this.log.push(`${n}\n`);
    this.log.push(`$ ${cmd.map(quoteArg).join(" ")}\n`);
    this.child = spawn(cmd[0], cmd.slice(1), {
      cwd,
      env: { ...process.env, COMPOSE_PROGRESS: "plain", BUILDKIT_PROGRESS: "plain", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child.stdout!.setEncoding("utf8").on("data", (d: string) => this.log.push(d));
    this.child.stderr!.setEncoding("utf8").on("data", (d: string) => this.log.push(d));
    this.child.on("error", (e) => this.log.push(`\n[mulvcm] failed to start: ${e.message}\n`));
    this.child.on("close", (code, signal) => {
      this.exitCode = code;
      this.endedAt = Date.now();
      this.log.push(`\n[mulvcm] exited with ${code ?? signal}\n`);
      this.emit("end");
    });
  }

  get running(): boolean {
    return this.endedAt === null;
  }

  kill(): void {
    if (this.running) this.child.kill("SIGTERM");
  }

  info(): JobInfo {
    return {
      id: this.id,
      title: this.title,
      cmd: this.cmd,
      cwd: this.cwd,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      exitCode: this.exitCode,
      running: this.running,
    };
  }
}

export class JobManager extends EventEmitter {
  private readonly jobs = new Map<string, Job>();

  run(title: string, cmd: string[], cwd: string, opts?: JobOptions): Job {
    const job = new Job(title, cmd, cwd, opts);
    this.jobs.set(job.id, job);
    job.on("end", () => this.emit("change", job.info()));
    this.emit("change", job.info());
    // keep the 40 most recent finished jobs
    const done = [...this.jobs.values()].filter((j) => !j.running);
    for (const j of done.slice(0, Math.max(0, done.length - 40))) this.jobs.delete(j.id);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): JobInfo[] {
    return [...this.jobs.values()].map((j) => j.info()).reverse();
  }
}
