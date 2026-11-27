// Podman quirks that break `docker compose` run from MulVCM. Everything here is a
// no-op on a real Docker engine.
//
// 1. Network IDs. Podman's Docker-compatible API reports a container's
//    NetworkSettings.Networks[<net>].NetworkID as the network *name*. Compose
//    (hasNetworkMismatch) wants it to equal the network's ID, so every `up`
//    recreates every service that sits on a compose network. Compose jobs go
//    through a local socket that rewrites those names to IDs.
//
// 2. Sidecars. Podman refuses to rename or remove a container whose network
//    namespace another container shares (`network_mode: service:x`), which is
//    exactly what compose does when it recreates `x`. Before `up`/`create`,
//    the sidecars of the targeted services are removed and added to the
//    targets, so compose creates them again inside the new namespace.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { DOCKER_BIN } from "./config.js";

const UPSTREAM = process.env.DOCKER_HOST?.startsWith("unix://")
  ? process.env.DOCKER_HOST.slice("unix://".length)
  : "/var/run/docker.sock";
const SHIM = process.env.MULVCM_SHIM_SOCK ?? "/run/mulvcm/docker.sock";
const INSPECT = /^(\/v[\d.]+)?\/containers\/(json|[^/?]+\/json)(\?|$)/;

function run(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(DOCKER_BIN, args, { maxBuffer: 16 * 1024 * 1024, env: env ?? process.env }, (err, out, errOut) =>
      err ? reject(new Error((errOut || err.message).trim())) : resolve(out),
    ),
  );
}

let podman: Promise<boolean> | null = null;
/** true when the engine behind the docker CLI is Podman (checked once). */
export function isPodman(): Promise<boolean> {
  podman ??= run(["version", "--format", "{{json .Server}}"])
    .then((out) => /podman/i.test(out))
    .catch(() => false);
  return podman;
}

// ------------------------------------------------------------------ shim

function upstreamJson(p: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: UPSTREAM, path: p, method: "GET" }, (res) => {
      let s = "";
      res.setEncoding("utf8").on("data", (d: string) => (s += d)).on("end", () => {
        try { resolve(JSON.parse(s)); } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function networkIds(): Promise<Map<string, string>> {
  const list = (await upstreamJson("/networks")) as { Name?: string; Id?: string }[];
  const m = new Map<string, string>();
  for (const n of Array.isArray(list) ? list : []) if (n.Name && n.Id) m.set(n.Name, n.Id);
  return m;
}

type Nets = Record<string, { NetworkID?: string } | null>;
function fixContainer(c: { NetworkSettings?: { Networks?: Nets } } | null, ids: Map<string, string>): void {
  const nets = c?.NetworkSettings?.Networks;
  if (!nets) return;
  for (const [name, n] of Object.entries(nets)) {
    if (!n) continue;
    const id = ids.get(n.NetworkID ?? "") ?? (n.NetworkID === name ? ids.get(name) : undefined);
    if (id) n.NetworkID = id;
  }
}

let shimReady: Promise<string | null> | null = null;
/** DOCKER_HOST for compose jobs: the fixing socket on Podman, null on Docker. */
export function composeDockerHost(): Promise<string | null> {
  shimReady ??= (async () => {
    if (!(await isPodman())) return null;
    fs.mkdirSync(path.dirname(SHIM), { recursive: true });
    fs.rmSync(SHIM, { force: true });
    const srv = http.createServer((req, res) => {
      const rewrite = req.method === "GET" && INSPECT.test(req.url ?? "");
      const up = http.request({ socketPath: UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (ur) => {
        if (!rewrite || ur.statusCode !== 200) {
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        ur.on("data", (d: Buffer) => chunks.push(d)).on("end", async () => {
          let body = Buffer.concat(chunks);
          try {
            const j = JSON.parse(body.toString("utf8"));
            const ids = await networkIds();
            for (const c of Array.isArray(j) ? j : [j]) fixContainer(c, ids);
            body = Buffer.from(JSON.stringify(j));
          } catch { /* pass through untouched */ }
          const h = { ...ur.headers };
          delete h["transfer-encoding"];
          h["content-length"] = String(body.length);
          res.writeHead(200, h);
          res.end(body);
        });
      });
      up.on("error", (e) => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        res.end(String(e));
      });
      req.pipe(up);
    });
    // attach / exec hijack the connection: splice it straight through
    srv.on("upgrade", (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
      const u = net.connect(UPSTREAM, () => {
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        u.write(raw + "\r\n");
        if (head.length) u.write(head);
        u.pipe(sock);
        sock.pipe(u);
      });
      u.on("error", () => sock.destroy());
      sock.on("error", () => u.destroy());
    });
    await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(SHIM, resolve));
    console.log(`mulvcm: podman engine: compose goes through ${SHIM} (network-ID fix)`);
    return `unix://${SHIM}`;
  })().catch((e) => {
    console.error(`mulvcm: podman shim failed, compose talks to podman directly: ${(e as Error).message}`);
    return null;
  });
  return shimReady;
}

// --------------------------------------------------------------- sidecars

// compose up/create flags that take a separate value
const VALUE_FLAGS = new Set(["-t", "--timeout", "--scale", "--pull", "--wait-timeout", "--exit-code-from", "--attach", "--no-attach"]);

interface Inspected {
  Id: string;
  Name: string;
  Config?: { Labels?: Record<string, string> };
  HostConfig?: { NetworkMode?: string };
}

/**
 * On Podman, before `up`/`create`: remove the sidecars (network_mode: service:x)
 * of the targeted services and add them to the targets. Returns the args to run.
 */
export async function prepareCompose(composeCmd: string[], file: string, args: string[], dockerHost: string | null): Promise<{ args: string[]; notes: string[] }> {
  const sub = args.findIndex((a) => a === "up" || a === "create");
  if (sub < 0 || !(await isPodman())) return { args, notes: [] };

  const targets: string[] = [];
  for (let i = sub + 1; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith("-")) targets.push(a);
  }

  const env = dockerHost ? { ...process.env, DOCKER_HOST: dockerHost } : process.env;
  const [bin, ...pre] = composeCmd;
  const compose = (a: string[]) =>
    new Promise<string | null>((resolve) =>
      execFile(bin, [...pre, "-f", file, ...a], { env, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) => resolve(err ? null : out + errOut)),
    );
  const ids = ((await compose(["ps", "-a", "-q"])) ?? "").split(/\s+/).filter(Boolean);
  if (!ids.length) return { args, notes: [] };
  const all = JSON.parse(await run(["inspect", ...ids])) as Inspected[];
  const service = (c: Inspected) => c.Config?.Labels?.["com.docker.compose.service"] ?? "";
  const name = (c: Inspected) => c.Name.replace(/^\//, "");
  // which containers compose is about to recreate (null: unknown). A dry run
  // happens before any build/pull, so it cannot see a new image coming.
  const willChangeImage = args.some((a) => a === "--build" || a.startsWith("--pull"));
  const plan = willChangeImage ? null : await compose(["--dry-run", ...args]);
  const recreating = plan === null ? null : new Set([...plan.matchAll(/Container (\S+) Recreate\s*$/gm)].map((m) => m[1]));

  const notes: string[] = [];
  const extra: string[] = [];
  for (const c of all) {
    const mode = c.HostConfig?.NetworkMode ?? "";
    if (!mode.startsWith("container:")) continue;
    const ref = mode.slice("container:".length);
    const parent = all.find((p) => p.Id.startsWith(ref) || p.Name.replace(/^\//, "") === ref);
    const parentSvc = parent ? service(parent) : "";
    if (targets.length && !targets.includes(parentSvc)) continue;
    if (recreating && !(parent && recreating.has(name(parent)))) continue;
    await run(["rm", "-f", c.Id]).catch((e) => notes.push(`  could not remove ${c.Name}: ${(e as Error).message}`));
    notes.push(`[mulvcm] podman: removed sidecar ${c.Name.replace(/^\//, "")} (shares ${parentSvc || ref}), compose recreates it`);
    const svc = service(c);
    if (targets.length && svc && !targets.includes(svc) && !extra.includes(svc)) extra.push(svc);
  }
  return { args: [...args, ...extra], notes };
}
