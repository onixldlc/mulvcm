import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { AGENT_NETWORK, AGENT_PORT, DOCKER_BIN, PROXY_TUN } from "./config.js";
import { COMPOSE_PROJECT } from "./scaffold.js";
import type { ConnFile } from "./connfile.js";

/**
 * Client for mulvcm-agent, the program inside every connector container (agent/).
 * Isolated (the default) the agent listens on its own loopback only and every request
 * goes through `docker exec <container> mulvcm-agent ctl <METHOD> <path>`. With
 * DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION it is reached by container name over
 * the shared AGENT_NETWORK, falling back to exec when that does not work.
 */

export type AgentState = "down" | "connecting" | "needs_otp" | "up" | "cert_mismatch" | "failed";

export interface AgentStatus {
  seq: number;
  type: string;
  state: AgentState;
  ip?: string;
  since?: string;
  error?: string;
  /** openconnect: the certificate pinned on first contact */
  pin?: string;
  /** openconnect: what the server presents now that the pin no longer matches */
  mismatchPin?: string;
  socks: boolean;
  nginx: boolean;
}

export class AgentError extends Error {}

/** How long a connect may take: login, a fresh OTP period and the tunnel's own wait. */
const CONNECT_TIMEOUT = 150_000;

export class AgentClient {
  /**
   * isolated: always exec; shared network: set once it did not answer.
   * ISOLATION RULE: in isolated mode MulVCM never reaches a connector over a network.
   * Joining every connector's network would bridge all VPNs through MulVCM. Everything
   * goes through docker exec into the container (mulvcm-agent ctl, or curl to
   * 127.0.0.1:7070; every connector image has curl). Do not add a network path here.
   */
  private viaExec = !PROXY_TUN;

  constructor(
    readonly container: string,
    private readonly conn: () => ConnFile,
  ) {}

  status(): Promise<AgentStatus> {
    return this.call("GET", "/status", undefined, 10_000);
  }

  /** Connect with the connection as it is now (MulVCM's copy wins over the mounted one). */
  up(): Promise<AgentStatus> {
    return this.call("POST", "/up", { config: this.conn() }, CONNECT_TIMEOUT);
  }

  otp(code: string): Promise<AgentStatus> {
    return this.call("POST", "/otp", { code, config: this.conn() }, CONNECT_TIMEOUT);
  }

  down(): Promise<AgentStatus> {
    return this.call("POST", "/down", undefined, 30_000);
  }

  /** Blocks until the status moves past seq (or ~25s pass). */
  events(after: number): Promise<AgentStatus> {
    return this.call("GET", `/events?after=${after}`, undefined, 40_000);
  }

  private async call<T>(method: string, path: string, body: unknown, timeout: number): Promise<T> {
    const json = body === undefined ? undefined : JSON.stringify(body);
    if (!this.viaExec) {
      let res: Response;
      try {
        res = await fetch(`http://${this.container}:${AGENT_PORT}${path}`, {
          method,
          headers: { authorization: `Bearer ${this.conn().agent.token}`, "content-type": "application/json" },
          body: json,
          signal: AbortSignal.timeout(timeout),
        });
      } catch (e) {
        if ((e as Error).name === "TimeoutError") throw new AgentError(`agent did not answer ${method} ${path} within ${timeout / 1000}s`);
        this.viaExec = true; // not reachable by name: no shared network here
        return this.call(method, path, body, timeout);
      }
      const data = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (!res.ok) throw new AgentError(data.error ?? `agent answered ${res.status}`);
      return data;
    }
    const out = await execCtl(this.container, [method, path], json, timeout);
    let data: T & { error?: string };
    try {
      data = JSON.parse(out.stdout) as T & { error?: string };
    } catch {
      throw new AgentError(out.stderr.trim() || out.stdout.trim() || `docker exec ${this.container} mulvcm-agent failed`);
    }
    if (out.code !== 0) throw new AgentError(data.error ?? (out.stderr.trim() || "agent call failed"));
    return data;
  }

  /**
   * Follow the agent's log from an offset (-1 = the end). Calls onData for every
   * chunk; resolves with the offset after the last byte read when the stream ends.
   * stop() ends it early.
   */
  follow(from: number, onData: (s: string) => void): { done: Promise<number>; stop: () => void } {
    const ac = new AbortController();
    let offset = from;
    const viaFetch = async (): Promise<number> => {
      const res = await fetch(`http://${this.container}:${AGENT_PORT}/logs?follow=1&from=${from}`, {
        headers: { authorization: `Bearer ${this.conn().agent.token}` },
        signal: ac.signal,
      });
      if (!res.ok || !res.body) throw new AgentError(`agent log: ${res.status}`);
      offset = Number(res.headers.get("x-log-start") ?? from);
      const dec = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        offset += chunk.byteLength;
        onData(dec.decode(chunk, { stream: true }));
      }
      return offset;
    };
    const viaExec = (): Promise<number> =>
      new Promise((resolve) => {
        const c = spawn(DOCKER_BIN, ["exec", this.container, "mulvcm-agent", "ctl", "GET", `/logs?follow=1&from=${from}`], { stdio: ["ignore", "pipe", "ignore"] });
        ac.signal.addEventListener("abort", () => c.kill("SIGTERM"));
        c.stdout.on("data", (b: Buffer) => {
          offset = Math.max(offset, 0) + b.byteLength;
          onData(b.toString("utf8"));
        });
        c.on("error", () => resolve(offset));
        c.on("close", () => resolve(offset));
      });
    const done = (async () => {
      if (!this.viaExec) {
        try {
          return await viaFetch();
        } catch (e) {
          if (ac.signal.aborted) return offset;
          if ((e as Error).name !== "TypeError") throw e;
          this.viaExec = true;
        }
      }
      return viaExec();
    })();
    return { done, stop: () => ac.abort() };
  }
}

function execCtl(container: string, args: string[], stdin: string | undefined, timeout: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(DOCKER_BIN, ["exec", "-i", container, "mulvcm-agent", "ctl", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => c.kill("SIGKILL"), timeout);
    c.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    c.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    c.stdin.on("error", () => {});
    c.stdin.end(stdin ?? "");
    c.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: e.message });
    });
    c.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function docker(args: string[]): Promise<boolean> {
  return new Promise((resolve) => execFile(DOCKER_BIN, args, { timeout: 20_000 }, (err) => resolve(!err)));
}

let network: Promise<string[]> | null = null;

/**
 * The network every connector joins (compose declares it external): create it when it
 * is missing and put MulVCM's own container on it, so agents answer by container name.
 * Outside a container the connect fails quietly and calls go through docker exec.
 * Returns notes for the session log; runs once per MulVCM process.
 */
export function ensureAgentNetwork(): Promise<string[]> {
  // isolated: there is no shared network to make or join
  if (!PROXY_TUN) return Promise.resolve([]);
  network ??= (async () => {
    const notes: string[] = [];
    if (!(await docker(["network", "inspect", AGENT_NETWORK]))) {
      // labelled as if the generated compose file had made it, so its `compose up`
      // takes the network as its own instead of refusing one it did not create
      const labels = [
        "--label", `com.docker.compose.project=${COMPOSE_PROJECT}`,
        "--label", `com.docker.compose.network=${AGENT_NETWORK}`,
      ];
      if (await docker(["network", "create", ...labels, AGENT_NETWORK])) notes.push(`created network ${AGENT_NETWORK}`);
      else notes.push(`could not create network ${AGENT_NETWORK}; compose up will fail until it exists`);
    }
    // the container id is the hostname by default; an error means already connected or not in a container
    if (await docker(["network", "connect", AGENT_NETWORK, os.hostname()])) notes.push(`joined network ${AGENT_NETWORK}`);
    return notes;
  })();
  return network;
}
