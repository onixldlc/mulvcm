// Is a container engine actually reachable from inside this container?
//
// MulVCM drives everything through `docker exec` / `docker compose`, which only
// works when the host's socket is bind-mounted in:
//     -v /var/run/docker.sock:/var/run/docker.sock
// Without it every Start would fail with "Cannot connect to the Docker daemon",
// so the UI greys the button out instead and shows what to mount.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { DOCKER_BIN } from "./config.js";

export interface EngineStatus {
  /** engine answered: `docker exec` and compose will work */
  ok: boolean;
  /** docker | podman */
  bin: string;
  /** the socket we expect to be mounted (empty for a TCP DOCKER_HOST) */
  socket: string;
  /** that socket exists in this container's filesystem */
  mounted: boolean;
  /** server version reported by the engine */
  version: string;
  /** why it is not ok */
  error: string;
}

const HOST = process.env.DOCKER_HOST ?? "";
const SOCKET = HOST.startsWith("unix://") ? HOST.slice("unix://".length) : HOST ? "" : "/var/run/docker.sock";
const TTL = 5000;

let cached: EngineStatus | null = null;
let checkedAt = 0;
let inflight: Promise<EngineStatus> | null = null;

function version(): Promise<{ version: string; error: string }> {
  return new Promise((resolve) =>
    execFile(DOCKER_BIN, ["version", "--format", "{{.Server.Version}}"], { timeout: 8000 }, (err, out, errOut) =>
      resolve(err ? { version: "", error: (errOut || err.message).trim().split("\n")[0] } : { version: out.trim(), error: "" }),
    ),
  );
}

/** Engine status, re-checked at most every 5s (`force` ignores the cache). */
export function engineStatus(force = false): Promise<EngineStatus> {
  if (!force && cached && Date.now() - checkedAt < TTL) return Promise.resolve(cached);
  inflight ??= (async () => {
    const mounted = SOCKET ? fs.existsSync(SOCKET) : true;
    const { version: v, error } = mounted ? await version() : { version: "", error: `${SOCKET} is not in this container — mount it with -v ${SOCKET}:${SOCKET}` };
    return { ok: !!v, bin: DOCKER_BIN, socket: SOCKET, mounted, version: v, error };
  })().then((s) => {
    cached = s;
    checkedAt = Date.now();
    inflight = null;
    return s;
  });
  return inflight;
}
