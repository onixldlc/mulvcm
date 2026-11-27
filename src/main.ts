import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { COMPOSE_CMD, DATA_DIR, DOCKER_BIN, HOST, PORT, STATIC_DIR, TOKEN_SETTING, WORKSPACE } from "./config.js";
import * as files from "./files.js";
import { readJson, Router, sendJson, sse, type Ctx } from "./http.js";
import { JobManager } from "./jobs.js";
import { composeDockerHost, prepareCompose } from "./podman.js";
import * as sidecars from "./sidecars.js";
import { effective, syncConnectors } from "./connectors.js";
import { readEnvSync } from "./files.js";
import { ProfileStore, publicProfile, type ProfileInput } from "./store.js";
import { HttpError, splitArgs } from "./util.js";
import { VpnManager } from "./vpn.js";

// ------------------------------------------------------------------ token

function loadToken(): string {
  if (TOKEN_SETTING !== "auto") return TOKEN_SETTING;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const f = path.join(DATA_DIR, "token");
  if (fs.existsSync(f)) {
    const t = fs.readFileSync(f, "utf8").trim();
    if (t) return t;
  }
  const t = randomBytes(18).toString("base64url");
  fs.writeFileSync(f, `${t}\n`, { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();
const TOKEN_BUF = Buffer.from(TOKEN);

function authorized(ctx: Ctx): boolean {
  const given = (ctx.req.headers["x-token"] as string | undefined) ?? ctx.url.searchParams.get("t") ?? "";
  const b = Buffer.from(given);
  return b.length === TOKEN_BUF.length && timingSafeEqual(b, TOKEN_BUF);
}

// ------------------------------------------------------------------ state

const store = new ProfileStore();
store.load();
syncConnectors(store);
const vpn = new VpnManager(store);
const jobs = new JobManager();

function profileView(id: string) {
  const p = store.get(id);
  if (!p) throw new HttpError(404, "profile not found");
  return { ...publicProfile(effective(p)), session: vpn.info(id) };
}

function argList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") return splitArgs(v);
  throw new HttpError(400, "args must be a string or string[]");
}

function listContainers(): Promise<unknown[]> {
  return new Promise((resolve) => {
    execFile(DOCKER_BIN, ["ps", "-a", "--format", "{{json .}}"], { timeout: 10_000 }, (err, stdout) => {
      if (err) return resolve([]);
      const out: unknown[] = [];
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const c = JSON.parse(line) as Record<string, unknown>;
          const names = c.Names;
          out.push({
            name: Array.isArray(names) ? names[0] : names,
            image: c.Image,
            state: c.State,
            status: c.Status,
          });
        } catch {
          /* skip */
        }
      }
      resolve(out);
    });
  });
}

// ----------------------------------------------------------------- routes

const r = new Router();

// profiles
r.on("GET", "/api/profiles", () => {
  syncConnectors(store); // pick up connectors added since start
  return store.list().map((p) => profileView(p.id));
});
r.on("POST", "/api/profiles", async ({ req }) => profileView(store.create(await readJson<ProfileInput>(req)).id));
r.on("PUT", "/api/profiles/:id", async ({ req, params }) => {
  store.update(params.id, await readJson<ProfileInput>(req));
  return profileView(params.id);
});
r.on("DELETE", "/api/profiles/:id", async ({ params }) => {
  const p = store.get(params.id);
  if (p?.envFile && "OC_SERVER" in readEnvSync(p.envFile)) {
    throw new HttpError(409, `linked to ${p.envFile}: delete the connector folder (or its OC_SERVER line) instead, or it comes right back`);
  }
  await vpn.remove(params.id);
  store.remove(params.id);
  return { ok: true };
});

// vpn sessions
r.on("POST", "/api/vpn/:id/start", async ({ params }) => {
  await vpn.session(params.id).start();
  return profileView(params.id);
});
r.on("POST", "/api/vpn/:id/stop", async ({ params }) => {
  await vpn.session(params.id).stop();
  return profileView(params.id);
});
r.on("POST", "/api/vpn/:id/restart", async ({ params }) => {
  await vpn.session(params.id).restart();
  return profileView(params.id);
});
r.on("POST", "/api/vpn/:id/input", async ({ req, params }) => {
  const { text } = await readJson<{ text?: string }>(req);
  vpn.session(params.id).send(String(text ?? ""));
  return profileView(params.id);
});
r.on("POST", "/api/vpn/:id/cert", async ({ req, params }) => {
  const { mode } = await readJson<{ mode?: string }>(req);
  if (mode !== "pin" && mode !== "once" && mode !== "reject") throw new HttpError(400, "mode = pin | once | reject");
  await vpn.session(params.id).trustCert(mode);
  return profileView(params.id);
});
r.on("POST", "/api/vpn/:id/clear-pin", async ({ params }) => {
  await vpn.session(params.id).clearPin();
  return profileView(params.id);
});
r.on("GET", "/api/vpn/:id/log", (ctx) => {
  const s = vpn.session(ctx.params.id);
  const onData = (d: string) => send("output", d);
  const send = sse(ctx, () => s.log.off("data", onData));
  send("snapshot", s.log.text());
  s.log.on("data", onData);
});

// global event stream (session state changes, job changes)
r.on("GET", "/api/events", (ctx) => {
  const onVpn = (info: unknown) => send("session", info);
  const onJob = (info: unknown) => send("job", info);
  const send = sse(ctx, () => {
    vpn.off("change", onVpn);
    jobs.off("change", onJob);
  });
  vpn.on("change", onVpn);
  jobs.on("change", onJob);
});

// workspace files
r.on("GET", "/api/files", () => files.listTree());
r.on("GET", "/api/file", async ({ url }) => ({ path: url.searchParams.get("path"), content: await files.readText(url.searchParams.get("path") ?? "") }));
r.on("PUT", "/api/file", async ({ req }) => {
  const { path: p, content } = await readJson<{ path?: string; content?: string }>(req);
  await files.writeText(String(p ?? ""), String(content ?? ""));
  return { ok: true };
});
r.on("DELETE", "/api/file", async ({ url }) => {
  await files.remove(url.searchParams.get("path") ?? "");
  return { ok: true };
});
r.on("POST", "/api/file/rename", async ({ req }) => {
  const { from, to } = await readJson<{ from?: string; to?: string }>(req);
  await files.rename(String(from ?? ""), String(to ?? ""));
  return { ok: true };
});

r.on("POST", "/api/env/from-file", async ({ req }) => {
  const b = await readJson<{ file?: string; envFile?: string; key?: string }>(req);
  return files.envFromFile(String(b.file ?? ""), String(b.envFile ?? ".env"), String(b.key ?? ""));
});

// compose / docker jobs
r.on("GET", "/api/compose/files", () => files.composeFiles());
r.on("POST", "/api/compose", async ({ req }) => {
  const body = await readJson<{ file?: string; args?: unknown }>(req);
  const abs = files.resolveSafe(String(body.file ?? ""));
  const dockerHost = await composeDockerHost();
  const { args, notes } = await prepareCompose(COMPOSE_CMD, abs, argList(body.args), dockerHost);
  const job = jobs.run(`compose ${args.join(" ")} (${files.relPath(abs)})`, [...COMPOSE_CMD, "-f", abs, ...args], path.dirname(abs), {
    env: dockerHost ? { DOCKER_HOST: dockerHost } : {},
    notes,
  });
  return job.info();
});
r.on("POST", "/api/docker", async ({ req }) => {
  const body = await readJson<{ args?: unknown; cwd?: string }>(req);
  const args = argList(body.args);
  const cwd = body.cwd ? files.resolveSafe(body.cwd) : WORKSPACE;
  return jobs.run(`${DOCKER_BIN} ${args.join(" ")}`, [DOCKER_BIN, ...args], cwd).info();
});
r.on("GET", "/api/containers", () => listContainers());

// nginx sidecars (per-VPN reverse proxies sharing the VPN container's netns)
r.on("GET", "/api/sidecars", () => sidecars.discover());
r.on("POST", "/api/sidecars/:name/test", ({ params }) => sidecars.test(params.name));
r.on("POST", "/api/sidecars/:name/reload", ({ params }) => sidecars.reload(params.name));
r.on("PUT", "/api/sidecars/:name/file", async ({ req, params }) => {
  const { path: p, content } = await readJson<{ path?: string; content?: string }>(req);
  return sidecars.saveAndReload(params.name, String(p ?? ""), String(content ?? ""));
});
r.on("POST", "/api/sidecars/:name/new", async ({ req, params }) => {
  const b = await readJson<{ mount?: string; filename?: string; content?: string }>(req);
  return sidecars.newFile(params.name, String(b.mount ?? ""), String(b.filename ?? ""), String(b.content ?? ""));
});
r.on("GET", "/api/jobs", () => jobs.list());
r.on("POST", "/api/jobs/:id/kill", ({ params }) => {
  const j = jobs.get(params.id);
  if (!j) throw new HttpError(404, "job not found");
  j.kill();
  return j.info();
});
r.on("GET", "/api/jobs/:id/log", (ctx) => {
  const j = jobs.get(ctx.params.id);
  if (!j) throw new HttpError(404, "job not found");
  const onData = (d: string) => send("output", d);
  const onEnd = () => send("end", j.info());
  const send = sse(ctx, () => {
    j.log.off("data", onData);
    j.off("end", onEnd);
  });
  send("snapshot", { text: j.log.text(), info: j.info() });
  j.log.on("data", onData);
  j.on("end", onEnd);
});

// ----------------------------------------------------------------- static

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function serveStatic(ctx: Ctx): void {
  const rel = ctx.url.pathname === "/" ? "index.html" : decodeURIComponent(ctx.url.pathname).replace(/^\/+/, "");
  const abs = path.resolve(STATIC_DIR, rel);
  if (!abs.startsWith(STATIC_DIR + path.sep)) return sendJson(ctx.res, 404, { error: "not found" });
  fs.readFile(abs, (err, data) => {
    if (err) return sendJson(ctx.res, 404, { error: "not found" });
    ctx.res.writeHead(200, { "content-type": MIME[path.extname(abs)] ?? "application/octet-stream", "cache-control": "no-cache" });
    ctx.res.end(data);
  });
}

// ----------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://local");
  const ctx: Ctx = { req, res, url, params: {} };
  try {
    if (!url.pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
      return serveStatic(ctx);
    }
    if (!authorized(ctx)) return sendJson(res, 401, { error: "bad or missing token" });
    const m = r.match(req.method ?? "GET", url.pathname);
    if (!m) return sendJson(res, 404, { error: "no such route" });
    ctx.params = m.params;
    const out = await m.handler(ctx);
    if (!res.headersSent) sendJson(res, 200, out ?? { ok: true });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : (e as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) sendJson(res, status, { error: (e as Error).message });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`mulvcm: workspace=${WORKSPACE} data=${DATA_DIR} docker=${DOCKER_BIN} compose="${COMPOSE_CMD.join(" ")}"`);
  console.log(`mulvcm: open http://localhost:${PORT}/?t=${TOKEN}`);
  vpn.autoStart();
  void composeDockerHost();
});

let shuttingDown = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    console.log(`mulvcm: ${sig}, disconnecting VPN sessions`);
    server.close();
    // give openconnect a moment to log out cleanly; docker stop's grace is 10s
    const hard = setTimeout(() => process.exit(0), 6000);
    void vpn.shutdown().then(() => setTimeout(() => process.exit(0), 1500));
    hard.unref();
  });
}
