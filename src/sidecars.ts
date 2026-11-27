import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { DOCKER_BIN, WORKSPACE } from "./config.js";
import { readText, relPath, resolveSafe, writeText } from "./files.js";
import { HttpError } from "./util.js";

/**
 * nginx sidecars = containers running nginx (image name contains "nginx", or label
 * mulvcm.nginx=true) that bind-mount config from the workspace into /etc/nginx.
 * Usually they share a VPN container's netns (network_mode: service:<vpn>), so nginx
 * reaches the VPN-side hosts directly — no SOCKS involved.
 */

export interface SidecarMount {
  source: string; // relative to workspace
  dest: string;
  dir: boolean;
}

export interface Sidecar {
  name: string;
  image: string;
  running: boolean;
  /** container whose netns it joins (network_mode: service:/container:) */
  via: string | null;
  mounts: SidecarMount[];
  files: string[];
}

interface Inspect {
  Id: string;
  Name: string;
  Config: { Image: string; Labels: Record<string, string> | null };
  State: { Running: boolean };
  HostConfig: { NetworkMode: string };
  Mounts: { Type: string; Source: string; Destination: string }[] | null;
}

function run(args: string[], timeout = 20_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(DOCKER_BIN, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

const insideWorkspace = (p: string) => p === WORKSPACE || p.startsWith(WORKSPACE + path.sep);

async function inspectAll(): Promise<Inspect[]> {
  const ids = await run(["ps", "-aq"]);
  if (ids.code !== 0) throw new HttpError(502, `${DOCKER_BIN} ps failed: ${ids.out}`);
  const list = ids.out.split(/\s+/).filter(Boolean);
  if (!list.length) return [];
  const r = await run(["inspect", ...list]);
  if (r.code !== 0) throw new HttpError(502, `${DOCKER_BIN} inspect failed: ${r.out}`);
  return JSON.parse(r.out) as Inspect[];
}

async function listConfFiles(abs: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string, depth: number): Promise<void> {
    const items = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (it.isFile()) out.push(relPath(p));
    }
  }
  await walk(abs, 0);
  return out.sort();
}

export async function discover(): Promise<Sidecar[]> {
  const all = await inspectAll();
  const nameOf = (ref: string): string => {
    const c = all.find((x) => x.Id.startsWith(ref) || x.Name.replace(/^\//, "") === ref);
    return c ? c.Name.replace(/^\//, "") : ref;
  };
  const out: Sidecar[] = [];
  for (const c of all) {
    const labelled = c.Config.Labels?.["mulvcm.nginx"] === "true";
    if (!labelled && !/nginx/i.test(c.Config.Image)) continue;
    const mounts: SidecarMount[] = [];
    const files: string[] = [];
    for (const m of c.Mounts ?? []) {
      if (m.Type !== "bind" || !m.Destination.startsWith("/etc/nginx") || !insideWorkspace(m.Source)) continue;
      const st = await fs.stat(m.Source).catch(() => null);
      if (!st) continue;
      mounts.push({ source: relPath(m.Source), dest: m.Destination, dir: st.isDirectory() });
      if (st.isDirectory()) files.push(...(await listConfFiles(m.Source)));
      else files.push(relPath(m.Source));
    }
    if (!mounts.length && !labelled) continue; // some unrelated nginx container
    const nm = c.HostConfig.NetworkMode ?? "";
    const via = nm.startsWith("container:") ? nameOf(nm.slice("container:".length)) : null;
    out.push({ name: c.Name.replace(/^\//, ""), image: c.Config.Image, running: c.State.Running, via, mounts, files: [...new Set(files)] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function sidecar(name: string): Promise<Sidecar> {
  const s = (await discover()).find((x) => x.name === name);
  if (!s) throw new HttpError(404, `no nginx sidecar named ${name}`);
  return s;
}

function ownsFile(s: Sidecar, rel: string): boolean {
  const abs = resolveSafe(rel);
  return s.mounts.some((m) => {
    const src = resolveSafe(m.source);
    return m.dir ? abs.startsWith(src + path.sep) : abs === src;
  });
}

export async function test(name: string): Promise<{ ok: boolean; output: string }> {
  const s = await sidecar(name);
  if (!s.running) throw new HttpError(409, `${name} is not running`);
  const r = await run(["exec", name, "nginx", "-t"]);
  return { ok: r.code === 0, output: r.out };
}

export async function reload(name: string): Promise<{ ok: boolean; output: string }> {
  const t = await test(name);
  if (!t.ok) return t;
  const r = await run(["exec", name, "nginx", "-s", "reload"]);
  return { ok: r.code === 0, output: `${t.output}\n${r.out || "reloaded"}`.trim() };
}

/**
 * Write a config file, run `nginx -t`; on failure restore the previous content so
 * the next container restart does not boot into a broken config. On success reload.
 */
export async function saveAndReload(
  name: string,
  rel: string,
  content: string,
): Promise<{ ok: boolean; output: string; reverted: boolean }> {
  const s = await sidecar(name);
  if (!ownsFile(s, rel)) throw new HttpError(400, `${rel} is not mounted into ${name}`);
  let previous: string | null = null;
  try {
    previous = await readText(rel);
  } catch {
    previous = null; // new file
  }
  await writeText(rel, content);
  if (!s.running) return { ok: true, output: `saved; ${name} is not running, nothing reloaded`, reverted: false };
  const r = await reload(name);
  if (r.ok) return { ...r, reverted: false };
  if (previous === null) await fs.rm(resolveSafe(rel), { force: true });
  else await writeText(rel, previous);
  return { ok: false, output: `${r.output}\n\n[mulvcm] nginx -t failed, previous file restored`, reverted: true };
}

/** Create a new file inside one of the sidecar's directory mounts. */
export async function newFile(name: string, mountSource: string, filename: string, content: string) {
  const s = await sidecar(name);
  const m = s.mounts.find((x) => x.source === mountSource && x.dir);
  if (!m) throw new HttpError(400, "not a directory mount of this sidecar");
  if (!/^[\w.-]+$/.test(filename)) throw new HttpError(400, "bad filename");
  const rel = `${m.source}/${filename}`;
  if (await fs.stat(resolveSafe(rel)).catch(() => null)) throw new HttpError(409, `${rel} already exists`);
  return { path: rel, ...(await saveAndReload(name, rel, content)) };
}
