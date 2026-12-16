import { spawn } from "node:child_process";
import path from "node:path";
import { COMPOSE_CMD, DOCKER_BIN, TERMINALS, WEB_TERMINAL_CONTAINER } from "./config.js";
import { resolveSafe } from "./files.js";
import { composeDockerHost, prepareCompose } from "./podman.js";
import { COMPOSE_FILE } from "./scaffold.js";

/**
 * DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS's browser side. On: `compose up -d web-terminal` from the generated
 * compose file (regenerateCompose put the service there). Off: its container, if one is
 * left from a run with the switch on, is removed — a switched-off terminal must not keep
 * running. Needs the engine; without it this only logs.
 */
export async function syncWebTerminal(): Promise<void> {
  if (!TERMINALS) {
    const exists = await run(DOCKER_BIN, ["container", "inspect", WEB_TERMINAL_CONTAINER]);
    if (exists.code !== 0) return;
    const rm = await run(DOCKER_BIN, ["rm", "-f", WEB_TERMINAL_CONTAINER]);
    console.log(
      rm.code === 0
        ? `mulvcm: DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS is off: removed ${WEB_TERMINAL_CONTAINER}`
        : `mulvcm: DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS is off but ${WEB_TERMINAL_CONTAINER} could not be removed: ${rm.out.trim()}`,
    );
    return;
  }
  const file = resolveSafe(COMPOSE_FILE);
  const dockerHost = await composeDockerHost();
  const { args } = await prepareCompose(COMPOSE_CMD, file, ["up", "-d", "web-terminal"], dockerHost);
  const r = await run(COMPOSE_CMD[0], [...COMPOSE_CMD.slice(1), "-f", file, ...args], path.dirname(file), dockerHost);
  console.log(r.code === 0 ? "mulvcm: web-terminal is up (DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS)" : `mulvcm: web-terminal did not start:\n${r.out.trim()}`);
}

function run(cmd: string, args: string[], cwd?: string, dockerHost?: string | null): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, env: dockerHost ? { ...process.env, DOCKER_HOST: dockerHost } : process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    c.stderr.setEncoding("utf8").on("data", (d: string) => (out += d));
    const timer = setTimeout(() => c.kill("SIGKILL"), 300_000);
    c.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, out: e.message });
    });
    c.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
  });
}
