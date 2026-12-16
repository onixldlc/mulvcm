import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { WORKSPACE } from "./config.js";
import { HttpError } from "./util.js";

const SKIP = new Set([".git", "node_modules", ".venv", "__pycache__"]);
const MAX_ENTRIES = 5000;
const MAX_READ = 2 * 1024 * 1024;
const COMPOSE_RE = /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i;

export interface Entry {
  path: string;
  type: "file" | "dir";
  size: number;
}

export function resolveSafe(rel: string): string {
  const p = path.resolve(WORKSPACE, String(rel ?? "").replace(/^\/+/, ""));
  if (p !== WORKSPACE && !p.startsWith(WORKSPACE + path.sep)) {
    throw new HttpError(400, "path escapes workspace");
  }
  return p;
}

export function relPath(abs: string): string {
  return path.relative(WORKSPACE, abs).split(path.sep).join("/");
}

export async function listTree(): Promise<Entry[]> {
  const out: Entry[] = [];
  async function walk(dir: string): Promise<void> {
    let items;
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const it of items) {
      if (out.length >= MAX_ENTRIES) return;
      if (SKIP.has(it.name)) continue;
      const abs = path.join(dir, it.name);
      if (it.isDirectory()) {
        out.push({ path: relPath(abs), type: "dir", size: 0 });
        await walk(abs);
      } else if (it.isFile()) {
        const st = await fs.stat(abs).catch(() => null);
        out.push({ path: relPath(abs), type: "file", size: st?.size ?? 0 });
      }
    }
  }
  await fs.mkdir(WORKSPACE, { recursive: true });
  await walk(WORKSPACE);
  return out;
}

export async function readText(rel: string): Promise<string> {
  const abs = resolveSafe(rel);
  const st = await fs.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, "not a file");
  if (st.size > MAX_READ) throw new HttpError(413, "file too large for the editor (>2MB)");
  const buf = await fs.readFile(abs);
  if (buf.includes(0)) throw new HttpError(415, "binary file");
  return buf.toString("utf8");
}

export async function writeText(rel: string, content: string): Promise<void> {
  const abs = resolveSafe(rel);
  if (abs === WORKSPACE) throw new HttpError(400, "path required");
  await mkdirOwned(path.dirname(abs));
  await fs.writeFile(abs, content, "utf8");
  if (isSecretFile(abs)) await fs.chmod(abs, 0o600);
  await matchOwner(abs);
}

/** .env files, keys and VPN configs carry credentials: owner-only. */
function isSecretFile(abs: string): boolean {
  const b = path.basename(abs);
  if (/\/conf\/[^/]+\.conf$/.test(abs)) return true; // a wg .conf holds the PrivateKey
  if (/\/certs\/[^/]+\.key$/.test(abs)) return true; // nginx's private key
  if (/\/creds\/[^/]+\.json$/.test(abs)) return true; // a connection: password, OTP secret, agent token
  return b === ".env" || b.endsWith(".env") || /\.(key|pem|ovpn|conf\.secret)$/.test(b) || /^id_[a-z0-9]+$/.test(b);
}

// ------------------------------------------------------------- ownership
// MulVCM runs as root in its container; files it creates in the bind-mounted
// services dir should belong to whoever owns that dir on the host, so you can
// still edit them there.

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

async function matchOwner(abs: string): Promise<void> {
  if (!isRoot) return;
  const st = await fs.stat(path.dirname(abs)).catch(() => null);
  if (st) await fs.chown(abs, st.uid, st.gid).catch(() => {});
}

export async function mkdirOwned(dir: string): Promise<void> {
  const first = await fs.mkdir(dir, { recursive: true });
  if (!first || !isRoot) return;
  // chown every directory mkdir just created, top-down
  const created: string[] = [];
  for (let d = dir; d.length >= first.length; d = path.dirname(d)) created.unshift(d);
  for (const d of created) await matchOwner(d);
}

// ------------------------------------------------------------------ .env

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

export function readEnvSync(rel: string): Record<string, string> {
  try {
    return parseEnv(fsSync.readFileSync(resolveSafe(rel), "utf8"));
  } catch {
    return {};
  }
}

/** Set KEY=value in an env file, replacing an existing line (comments/other keys kept). Mode 600. */
export async function upsertEnvFile(envRel: string, key: string, value: string): Promise<string> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new HttpError(400, "variable name must match [A-Za-z_][A-Za-z0-9_]*");
  const envAbs = resolveSafe(envRel);
  if (envAbs === WORKSPACE) throw new HttpError(400, "env file path required");
  const cur = await fs.readFile(envAbs, "utf8").catch(() => "");
  const lines = cur ? cur.replace(/\n$/, "").split("\n") : [];
  const re = new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);
  const line = `${key}=${/[\s#"']/.test(value) ? JSON.stringify(value) : value}`;
  const i = lines.findIndex((l) => re.test(l));
  if (i >= 0) lines[i] = line;
  else lines.push(line);
  await mkdirOwned(path.dirname(envAbs));
  await fs.writeFile(envAbs, `${lines.join("\n")}\n`, { mode: 0o600 });
  await fs.chmod(envAbs, 0o600); // mode above only applies when the file is created
  await matchOwner(envAbs);
  return relPath(envAbs);
}

export async function remove(rel: string): Promise<void> {
  const abs = resolveSafe(rel);
  if (abs === WORKSPACE) throw new HttpError(400, "refusing to delete the workspace root");
  await fs.rm(abs, { recursive: true });
}

export async function rename(from: string, to: string): Promise<void> {
  const a = resolveSafe(from);
  const b = resolveSafe(to);
  if (a === WORKSPACE || b === WORKSPACE) throw new HttpError(400, "path required");
  await mkdirOwned(path.dirname(b));
  await fs.rename(a, b);
}

/**
 * Base64-encode a workspace file into KEY=... of an env file (created/updated in place).
 * For images that take their config as an env var (OpnSOCKS/sshSOCKS CONFIG_BASE64).
 */
export async function envFromFile(fileRel: string, envRel: string, key: string): Promise<{ envFile: string; key: string; bytes: number }> {
  const src = resolveSafe(fileRel);
  const st = await fs.stat(src).catch(() => null);
  if (!st?.isFile()) throw new HttpError(404, "source is not a file");
  if (st.size > 1024 * 1024) throw new HttpError(413, "source file over 1MB");
  const b64 = (await fs.readFile(src)).toString("base64");
  const envFile = await upsertEnvFile(envRel, key, b64);
  return { envFile, key, bytes: st.size };
}

export async function composeFiles(): Promise<string[]> {
  return (await listTree()).filter((e) => e.type === "file" && COMPOSE_RE.test(e.path)).map((e) => e.path);
}
