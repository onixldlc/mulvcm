import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import path from "node:path";
import { COMPOSE_CMD, DOCKER_BIN } from "./config.js";
import { effective, savePin } from "./connectors.js";
import { resolveSafe } from "./files.js";
import { OutputLog } from "./log.js";
import { composeDockerHost, prepareCompose } from "./podman.js";
import { COMPOSE_FILE, regenerateCompose } from "./scaffold.js";
import type { Profile, ProfileStore } from "./store.js";
import { HttpError, quoteArg, splitArgs } from "./util.js";

export type VpnState =
  | "stopped"
  | "starting"
  | "authenticating"
  | "prompt"
  | "connected"
  | "reconnecting"
  | "stopping"
  | "exited";

export type PromptKind = "cert" | "username" | "password" | "otp" | "group" | "text";

export interface Prompt {
  id: number;
  kind: PromptKind;
  text: string;
  secret: boolean;
  /** cert prompts: the fingerprint openconnect suggested for --servercert */
  pin?: string;
  /** cert prompts: why the cert was rejected */
  reason?: string;
  /** group prompts: choices parsed from "GROUP: [a|b]:" */
  options?: string[];
  /** false when openconnect already exited (pin mismatch) — only "pin & restart" makes sense */
  live: boolean;
}

export interface SessionInfo {
  id: string;
  state: VpnState;
  prompt: Prompt | null;
  ip: string | null;
  since: number | null;
  lastError: string | null;
  exitCode: number | null;
  restarts: number;
  nextRestartAt: number | null;
}

const RE = {
  suggestedPin: /--servercert\s+((?:pin-sha256|sha256|sha1):\S+)/i,
  certFail: /(?:Server )?certificate verify failed:?\s*(.*)|certificate does not match hostname.*/i,
  mismatch: /certificate didn'?t match:?\s*((?:pin-sha256|sha256|sha1):\S+)?/i,
  connected: /(?:Connected as|Configured as)\s+([0-9a-fA-F.:]+)/,
  tunnelUp: /ESP session established|DTLS connected|Established DTLS|ESP tunnel connected/i,
  reconnect: /attempt(?:ing)? to reconnect|reconnecting to/i,
  error:
    /Failed to obtain WebVPN cookie|Login failed|Authentication failed|Failed to open tun|Failed to connect|Cookie was rejected|Failed to complete authentication|Creating SSL connection failed/i,
  certPrompt: /Enter 'yes' to accept/i,
  promptEnd: /[:?>]\s*$/,
  group: /group/i,
  user: /user ?name|^\s*login\s*:|e-?mail/i,
  pass: /pass/i,
  otp: /otp|token|one[- ]?time|second|2fa|mfa|response|verif|passcode|code|challenge/i,
};

/** The steps Start runs in the container, in order. */
type Phase = "up" | "cert" | "login" | "otp";

/** The process the tunnel runs as inside the container. */
function procOf(p: Profile): string {
  return p.type === "openvpn" ? "openvpn" : "openconnect";
}

/** Compose service name of a generated connection: creds/<name>.env -> <name>. */
function serviceOf(p: Profile): string {
  const f = p.envFile.slice(p.envFile.lastIndexOf("/") + 1);
  return f.endsWith(".env") ? f.slice(0, -4) : f;
}

function buildArgs(p: Profile): string[] {
  const args = ["--protocol", p.protocol || "anyconnect"];
  if (p.user) args.push("--user", p.user);
  if (p.authgroup) args.push("--authgroup", p.authgroup);
  if (p.servercert) args.push("--servercert", p.servercert);
  if (p.verbose) args.push("-v");
  args.push(...splitArgs(p.extraArgs));
  args.push(p.server);
  return args;
}

/**
 * One openconnect process for one profile. stdin/stdout stay attached to us,
 * so prompts (cert, password, OTP, group) can be answered at any time —
 * automatically from the profile or by a human through the web UI.
 */
export class Session extends EventEmitter {
  readonly log = new OutputLog();
  state: VpnState = "stopped";
  prompt: Prompt | null = null;
  ip: string | null = null;
  since: number | null = null;
  lastError: string | null = null;
  exitCode: number | null = null;
  restarts = 0;
  nextRestartAt: number | null = null;

  private child: ChildProcess | null = null;
  private container = "";
  /** openconnect | openvpn — what to signal and watch inside the container */
  private proc = "openconnect";
  private partial = "";
  private promptSeq = 0;
  private suggestedPin: string | null = null;
  private certReason: string | null = null;
  private mismatchPin: string | null = null;
  private answered = { user: false, password: false, group: false };
  private stopRequested = false;
  private restartAfterExit = false;
  private launching = false;
  /** which container script is running: login.sh or set-otp.sh */
  private scriptPhase: Phase | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private promptTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private killTimer: NodeJS.Timeout | null = null;

  constructor(readonly id: string, private readonly store: ProfileStore) {
    super();
  }

  /** Profile with its connector .env (if linked) applied — read fresh on every use. */
  private profile(): Profile {
    const p = this.store.get(this.id);
    if (!p) throw new HttpError(404, "profile not found");
    return effective(p);
  }

  get running(): boolean {
    return this.child !== null;
  }

  /** Generated connectors log in through their own scripts instead of a raw openconnect. */
  private get scripted(): boolean {
    return !!this.store.get(this.id)?.envFile;
  }

  info(): SessionInfo {
    return {
      id: this.id,
      state: this.state,
      prompt: this.prompt,
      ip: this.ip,
      since: this.since,
      lastError: this.lastError,
      exitCode: this.exitCode,
      restarts: this.restarts,
      nextRestartAt: this.nextRestartAt,
    };
  }

  private setState(s: VpnState): void {
    this.state = s;
    this.emit("change");
  }

  private note(msg: string): void {
    const lead = this.log.endsWithNewline() ? "" : "\n";
    this.log.push(`${lead}[mulvcm] ${msg}\n`);
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    if (this.child || this.launching) return;
    this.launching = true;
    try {
      this.clearRestartTimer();
      const p = this.profile();
      // an openvpn connection takes its remote from the .ovpn, so it needs no server
      if (!p.server && p.type !== "openvpn") throw new HttpError(400, "profile has no server");
      if (!p.container) throw new HttpError(400, "profile has no container");
      this.stopRequested = false;
      this.restartAfterExit = false;
      this.answered = { user: false, password: false, group: false };
      this.suggestedPin = this.certReason = this.mismatchPin = null;
      this.prompt = null;
      this.ip = this.since = this.exitCode = null;
      this.lastError = null;
      this.partial = "";
      this.container = p.container;
      this.proc = procOf(p);
      this.setState("starting");

      // A generated connector logs in through its own scripts: login.sh brings the
      // tunnel up from a stored cookie or a password, and asks for a one-time code by
      // exiting 10. MulVCM then shows the OTP card and answers it with set-otp.sh, so
      // the flow a human would run by hand is the flow the button runs.
      if (p.envFile) {
        // but the scripts run with `docker exec`, so the container has to exist first:
        // compose up brings it up (and builds it the first time). The login step
        // follows in onScriptExit.
        await this.composeUp(serviceOf(p));
        return;
      }

      // A previous mulvcm run may have left an orphan openconnect in the container
      // (killing `docker exec` does not kill the process inside). One tunnel per netns.
      await this.signalRemote("KILL");

      const args = buildArgs(p);
      const cmd = [DOCKER_BIN, "exec", "-i", this.container, "openconnect", ...args];
      this.note(`$ ${cmd.map(quoteArg).join(" ")}`);

      const child = spawn(cmd[0], cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
      this.child = child;
      child.stdout!.setEncoding("utf8").on("data", (d: string) => this.onData(d));
      child.stderr!.setEncoding("utf8").on("data", (d: string) => this.onData(d));
      child.stdin!.on("error", () => {});
      child.on("error", (e) => {
        this.lastError = `spawn failed: ${e.message}`;
        this.note(this.lastError);
      });
      child.on("close", (code, signal) => this.onExit(child, code, signal));
      this.setState("authenticating");
    } finally {
      this.launching = false;
    }
  }

  async stop(): Promise<void> {
    this.clearRestartTimer();
    this.clearWatch();
    this.stopRequested = true;
    this.restartAfterExit = false;
    if (this.scripted) {
      this.setState("stopping");
      this.child?.kill("SIGTERM"); // cancel a login that is still running
      await this.signalRemote("INT"); // and stop the tunnel inside the container
      this.prompt = null;
      this.ip = this.since = null;
      this.stopRequested = false;
      this.setState("stopped");
      return;
    }
    if (!this.child) {
      this.prompt = null;
      if (this.state !== "stopped") this.setState("stopped");
      return;
    }
    this.setState("stopping");
    await this.interrupt();
  }

  async restart(): Promise<void> {
    this.clearRestartTimer();
    if (this.scripted) {
      await this.stop();
      return this.start();
    }
    if (!this.child) return this.start();
    this.stopRequested = true;
    this.restartAfterExit = true;
    this.setState("stopping");
    await this.interrupt();
  }

  /** SIGINT = clean logout; escalate to SIGKILL after 8s. */
  private async interrupt(): Promise<void> {
    const child = this.child;
    if (!child) return;
    await this.signalRemote("INT");
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = setTimeout(() => {
      if (this.child !== child) return;
      this.note("openconnect did not exit after SIGINT, killing");
      void this.signalRemote("KILL");
      child.kill("SIGKILL");
    }, 8000);
  }

  private signalRemote(sig: "INT" | "KILL"): Promise<void> {
    const c = this.container;
    return new Promise((resolve) => {
      const k = spawn(DOCKER_BIN, ["exec", c, "pkill", `-${sig}`, "-x", this.proc], { stdio: "ignore" });
      k.on("error", () => resolve());
      k.on("close", () => resolve());
    });
  }

  // ------------------------------------------------------- container scripts

  /** Stream a step's output into the session log and continue in onScriptExit. */
  private attach(child: ChildProcess, phase: Phase): void {
    this.child = child;
    this.scriptPhase = phase;
    const onOut = (d: string) => {
      this.log.push(d);
      // compose output is build logs, not openconnect: reading prompts out of it
      // would invent a password question out of whatever an image prints
      if (phase === "up") return;
      for (const l of d.split("\n")) {
        const line = l.replace(/\r$/, "");
        let m: RegExpExecArray | null;
        if ((m = /^SERVERCERT=(\S+)/.exec(line))) {
          // first contact: the script read the fingerprint, keep it in the .env
          this.suggestedPin = m[1];
          void savePin(this.store, this.id, m[1]).catch(() => {});
        } else if ((m = /^SERVERCERT_MISMATCH=(\S+)/.exec(line))) {
          this.mismatchPin = m[1];
        } else {
          this.scanLine(line);
        }
      }
    };
    child.stdout!.setEncoding("utf8").on("data", onOut);
    child.stderr!.setEncoding("utf8").on("data", onOut);
    child.stdin?.on("error", () => {});
    child.on("error", (e) => {
      this.lastError = `spawn failed: ${e.message}`;
      this.note(this.lastError);
    });
    child.on("close", (code) => this.onScriptExit(child, code));
    this.setState(phase === "up" ? "starting" : "authenticating");
  }

  /**
   * `compose up -d --build <service>` for this connection: creates the container the
   * scripts live in, and rebuilds it so a regenerated connector folder takes effect.
   * Already up and unchanged is a no-op, so Start can always run it.
   */
  private async composeUp(service: string): Promise<void> {
    const file = resolveSafe(COMPOSE_FILE);
    if (!fsSync.existsSync(file)) await regenerateCompose(); // deleted by hand: write it again
    const dockerHost = await composeDockerHost();
    const { args, notes } = await prepareCompose(COMPOSE_CMD, file, ["up", "-d", "--build", service], dockerHost);
    for (const n of notes) this.note(n);
    const cmd = [...COMPOSE_CMD, "-f", file, ...args];
    this.note(`$ ${cmd.map(quoteArg).join(" ")}`);
    this.attach(
      spawn(cmd[0], cmd.slice(1), {
        cwd: path.dirname(file),
        env: dockerHost ? { ...process.env, DOCKER_HOST: dockerHost } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
      "up",
    );
  }

  /** Run one of the connector's scripts, streaming its output into the session log. */
  private runScript(args: string[], phase: "cert" | "login" | "otp", stdin?: string): void {
    const cmd = [DOCKER_BIN, "exec", "-i", this.container, ...args];
    this.note(`$ ${cmd.map(quoteArg).join(" ")}`);
    const child = spawn(cmd[0], cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    this.attach(child, phase);
    // the one-time code goes in on stdin, so it never shows up in a process list
    if (stdin !== undefined) {
      child.stdin!.write(`${stdin}\n`);
      child.stdin!.end();
    }
  }

  /** login.sh / set-otp.sh finished: 0 = connected, 10 = needs a code, else failed. */
  private onScriptExit(child: ChildProcess, code: number | null): void {
    if (this.child !== child) return;
    this.child = null;
    const phase = this.scriptPhase;
    this.scriptPhase = null;
    this.exitCode = code;
    if (this.stopRequested) {
      this.stopRequested = false;
      this.setState("stopped");
      return;
    }
    if (code === 0) {
      this.prompt = null;
      // the container is up: openconnect reads the certificate first when nothing is
      // pinned yet, openvpn always runs start.sh, which only stages its .ovpn
      if (phase === "up") {
        const p = this.profile();
        const stage = p.type === "openvpn" || !p.servercert;
        return this.runScript([stage ? "start.sh" : "run.sh"], stage ? "cert" : "login");
      }
      // the certificate step only pins; the login is the next script
      if (phase === "cert") return this.runScript(["run.sh"], "login");
      this.markConnected();
      this.watchTunnel();
      return;
    }
    if (code === 10) {
      this.lastError = null;
      const manual = this.profile().type === "openvpn" && this.profile().manualOtp;
      this.ask({ kind: "otp", text: manual ? "One-time code (goes next to the password)" : "One-time code", secret: false });
      return;
    }
    if (code === 11) {
      this.lastError = "pinned server certificate does not match";
      this.prompt = {
        id: ++this.promptSeq,
        kind: "cert",
        text: "The pinned server certificate no longer matches. The server now presents:",
        reason: "pinned certificate mismatch",
        pin: this.mismatchPin ?? undefined,
        secret: false,
        live: false, // only "Trust & pin" makes sense: the script already exited
      };
      this.setState("exited");
      return;
    }
    const script = phase === "up" ? "compose up" : phase === "otp" ? "set-otp.sh" : phase === "cert" ? "start.sh" : "run.sh";
    this.lastError = this.log.lastLine() || `${script} exited with code ${code}`;
    // A wrong code is worth another try rather than a dead session — except with manual
    // OTP, where the code went in next to the password: openvpn made its one attempt
    // with it and there is no cookie or pin to resume from, so Start runs the lot again.
    const p = this.profile();
    const oneShot = p.type === "openvpn" && p.manualOtp;
    if (phase === "otp" && !oneShot) this.ask({ kind: "otp", text: "One-time code (the last one was rejected)", secret: false });
    else this.setState("exited");
  }

  /** openconnect runs inside the container, so poll it to notice a dropped tunnel. */
  private watchTunnel(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => {
      if (this.state !== "connected" || this.child) return;
      const c = spawn(DOCKER_BIN, ["exec", this.container, "pgrep", "-x", this.proc], { stdio: "ignore" });
      c.on("error", () => {});
      c.on("close", (code) => {
        if (code === 0 || this.state !== "connected") return;
        this.clearWatch();
        this.ip = this.since = null;
        this.lastError = "the tunnel is no longer running in the container";
        this.note(this.lastError);
        this.setState("exited");
      });
    }, 15_000);
    this.watchTimer.unref();
  }

  private clearWatch(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    for (const t of [this.promptTimer, this.killTimer]) if (t) clearTimeout(t);
    this.promptTimer = this.killTimer = null;
    this.partial = "";
    this.exitCode = code;
    if (code && !this.lastError) this.lastError = this.log.lastLine() || `openconnect exited with code ${code}`;
    this.ip = this.since = null;
    this.prompt = null;
    this.note(`openconnect exited (${signal ? `signal ${signal}` : `code ${code}`})`);

    if (this.restartAfterExit) {
      this.restartAfterExit = false;
      this.setState("starting");
      setTimeout(() => void this.start().catch((e) => this.fail(e)), 500);
      return;
    }
    if (this.stopRequested) {
      this.setState("stopped");
      return;
    }
    if (this.mismatchPin) {
      // --servercert pin no longer matches: openconnect quits. Ask whether to re-pin.
      this.prompt = {
        id: ++this.promptSeq,
        kind: "cert",
        text: "The pinned server certificate no longer matches. The server now presents:",
        reason: "pinned certificate mismatch",
        pin: this.mismatchPin,
        secret: false,
        live: false,
      };
      this.setState("exited");
      return;
    }
    this.setState("exited");
    if (this.store.get(this.id)?.autoRestart) this.scheduleRestart();
  }

  private fail(e: unknown): void {
    this.lastError = e instanceof Error ? e.message : String(e);
    this.note(`start failed: ${this.lastError}`);
    this.setState("exited");
  }

  private scheduleRestart(): void {
    const delay = Math.min(60_000, 2000 * 2 ** this.restarts);
    this.restarts++;
    this.nextRestartAt = Date.now() + delay;
    this.note(`auto-restart in ${Math.round(delay / 1000)}s (attempt ${this.restarts})`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.nextRestartAt = null;
      void this.start().catch((e) => this.fail(e));
    }, delay);
    this.emit("change");
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.nextRestartAt = null;
  }

  // ----------------------------------------------------------------- output

  private onData(chunk: string): void {
    this.log.push(chunk);
    const lines = (this.partial + chunk).split("\n");
    this.partial = lines.pop() ?? "";
    for (const l of lines) this.scanLine(l.replace(/\r$/, ""));
    if (this.promptTimer) clearTimeout(this.promptTimer);
    this.promptTimer = this.partial.trim() ? setTimeout(() => this.checkPrompt(), 250) : null;
  }

  private scanLine(line: string): void {
    if (!line.trim()) return;
    // openconnect moved on: whatever prompt we showed is stale now
    if (this.prompt?.live) {
      this.prompt = null;
      if (this.state === "prompt") this.setState("authenticating");
    }
    let m: RegExpExecArray | null;
    if ((m = RE.suggestedPin.exec(line))) this.suggestedPin = m[1];
    if ((m = RE.certFail.exec(line))) this.certReason = (m[1] || m[0]).trim();
    if ((m = RE.mismatch.exec(line))) {
      this.lastError = "pinned server certificate does not match";
      if (m[1]) this.mismatchPin = m[1];
    }
    if ((m = RE.connected.exec(line))) {
      this.ip = m[1];
      this.markConnected();
    } else if (RE.tunnelUp.test(line)) {
      this.markConnected();
    }
    if (RE.reconnect.test(line) && this.state === "connected") this.setState("reconnecting");
    if (RE.error.test(line)) {
      this.lastError = line.trim().slice(0, 300);
      this.emit("change");
    }
  }

  private markConnected(): void {
    if (this.state === "connected") return;
    if (this.since === null) this.since = Date.now();
    this.restarts = 0;
    this.lastError = null;
    this.setState("connected");
  }

  // ---------------------------------------------------------------- prompts

  private checkPrompt(): void {
    this.promptTimer = null;
    const text = this.partial.trim();
    if (!text || !this.child) return;
    if (!RE.certPrompt.test(text) && !RE.promptEnd.test(text)) return;
    if (this.prompt?.text === text) return;
    this.handlePrompt(text);
  }

  private handlePrompt(text: string): void {
    const p = this.profile();

    if (RE.certPrompt.test(text)) {
      const pin = this.suggestedPin;
      if (p.autoTrustCert && pin) {
        this.note(`autoTrustCert: pinning ${pin}`);
        void this.pinAndRestart(pin).catch((e) => this.fail(e));
        return;
      }
      this.ask({ kind: "cert", text, pin: pin ?? undefined, reason: this.certReason ?? undefined, secret: false });
      return;
    }

    const isGroup = RE.group.test(text);
    const isUser = !isGroup && RE.user.test(text);
    const isPass = RE.pass.test(text);
    const isOtp = !isGroup && !isUser && RE.otp.test(text);

    if (isGroup) {
      if (p.authgroup && !this.answered.group) {
        this.answered.group = true;
        return this.autoAnswer(p.authgroup, false);
      }
      const opts = /\[([^\]]+)\]/.exec(text)?.[1].split("|").map((s) => s.trim()).filter(Boolean);
      return this.ask({ kind: "group", text, options: opts, secret: false });
    }
    if (isUser) {
      if (p.user && !this.answered.user) {
        this.answered.user = true;
        return this.autoAnswer(p.user, false);
      }
      return this.ask({ kind: "username", text, secret: false });
    }
    if (isPass && !isOtp && !this.answered.password) {
      if (p.password) {
        this.answered.password = true;
        return this.autoAnswer(p.password, true);
      }
      return this.ask({ kind: "password", text, secret: true });
    }
    if (isOtp || isPass) {
      // second "Password:" after the real password is almost always the OTP;
      // these arrive by mail/SMS, so a human answers them in the UI
      return this.ask({ kind: "otp", text, secret: false });
    }
    this.ask({ kind: "text", text, secret: false });
  }


  private ask(p: Omit<Prompt, "id" | "live">): void {
    this.prompt = { ...p, id: ++this.promptSeq, live: true };
    this.setState("prompt");
  }

  private autoAnswer(value: string, secret: boolean, tag = "auto"): void {
    this.log.push(`${secret ? "********" : value}  [${tag}]\n`);
    this.write(value);
  }

  private write(value: string): void {
    if (!this.child) throw new HttpError(409, "openconnect is not running");
    this.child.stdin!.write(`${value}\n`);
    this.partial = "";
  }

  /** Answer the current prompt, or just push a line into openconnect's stdin. */
  send(value: string): void {
    if (this.scripted) {
      if (this.child) throw new HttpError(409, "a login is already running");
      if (!value.trim()) throw new HttpError(400, "no code given");
      // a code can arrive after a MulVCM restart, when nothing set these up yet
      const p = this.profile();
      if (!p.container) throw new HttpError(400, "profile has no container");
      this.container = p.container;
      this.proc = procOf(p);
      this.prompt = null;
      this.log.push("********  [otp]\n");
      this.runScript(["set-otp.sh"], "otp", value.trim());
      return;
    }
    if (!this.child) throw new HttpError(409, "openconnect is not running");
    const pr = this.prompt;
    if (pr?.kind === "password") this.answered.password = true;
    if (pr?.kind === "username") this.answered.user = true;
    if (pr?.kind === "group") this.answered.group = true;
    this.log.push(`${pr?.secret ? "********" : value}\n`);
    this.write(value);
    this.prompt = null;
    if (this.state === "prompt") this.setState("authenticating");
    else this.emit("change");
  }

  async trustCert(mode: "pin" | "once" | "reject"): Promise<void> {
    if (mode === "pin") {
      const pin = this.prompt?.pin ?? this.mismatchPin ?? this.suggestedPin;
      if (!pin) throw new HttpError(400, "no certificate fingerprint captured yet");
      await this.pinAndRestart(pin);
      return;
    }
    if (!this.child) throw new HttpError(409, "openconnect is not running");
    if (mode === "reject") this.stopRequested = true;
    this.send(mode === "once" ? "yes" : "no");
  }

  private async pinAndRestart(pin: string): Promise<void> {
    // written before the restart, because start() reads the pin back from the profile/.env
    await savePin(this.store, this.id, pin);
    const where = this.store.get(this.id)?.envFile;
    this.note(`pinned server certificate ${pin}${where ? ` (saved to ${where})` : ""}; restarting with --servercert`);
    this.prompt = null;
    this.mismatchPin = null;
    if (this.child) {
      this.stopRequested = true;
      this.restartAfterExit = true;
      this.setState("stopping");
      try {
        this.write("no"); // abort the cert prompt; process exits, onExit restarts it
      } catch {
        /* already gone */
      }
      void this.interrupt();
    } else {
      void this.start().catch((e) => this.fail(e));
    }
  }

  async clearPin(): Promise<void> {
    await savePin(this.store, this.id, "");
    this.store.update(this.id, { servercert: "" });
    this.note("cleared pinned server certificate");
    this.emit("change");
  }
}

export class VpnManager extends EventEmitter {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly store: ProfileStore) {
    super();
    this.setMaxListeners(0);
  }

  session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      if (!this.store.get(id)) throw new HttpError(404, "profile not found");
      const created = new Session(id, this.store);
      created.on("change", () => this.emit("change", created.info()));
      this.sessions.set(id, created);
      s = created;
    }
    return s;
  }

  info(id: string): SessionInfo {
    return this.session(id).info();
  }

  async remove(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    await s.stop();
    s.removeAllListeners();
    this.sessions.delete(id);
  }

  autoStart(): void {
    for (const p of this.store.list()) {
      if (p.autoStart && effective(p).server) void this.session(p.id).start().catch(() => {});
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.stop()));
  }
}
