import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { parseEnv, resolveSafe, writeText } from "./files.js";
import { PROXY_TUN, TERMINALS, WEB_TERMINAL_URL } from "./config.js";
import type { VpnType } from "./store.js";
import type { KeepAlive } from "./keepalive.js";

/**
 * creds/<name>.json — one connection, read by MulVCM and (mounted read-only on
 * /etc/mulvcm/connection.json) by the mulvcm-agent in its container. Only the section
 * of the connection's own type is written, so a WireGuard file never carries
 * openconnect or openvpn settings.
 */
export interface ConnFile {
  /** the name as it was typed; the file, folder and image use its lowercase form */
  name: string;
  type: VpnType;
  container: string;
  /**
   * Every host port the container publishes, as compose lines
   * ("[ip:]hostPort:containerPort[/proto]") — one list, nothing else: nginx is a line to
   * :443, node-terminal (DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS) a line to :7022,
   * microsocks (DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION) a line to :1080.
   * Older files had http / socks / terminal numbers; they are read into lines.
   */
  ports: { publish: string[] };
  /** only when credential input is on; wireguard hooks see them as $VPN_USER / $VPN_PASSWORD */
  auth?: { user: string; password: string };
  otp: {
    enabled: boolean;
    /** TOTP seed (base32): with OTP on, the agent generates the code with quick-gotp */
    secret?: string;
    /** openvpn only: the code goes next to the password (pw123456) */
    manual?: boolean;
  };
  openconnect?: { server: string; protocol?: string; authgroup?: string; servercert?: string; extraArgs?: string };
  /** config: a path in the container; empty = the first *.ovpn in connector/<name>/conf/ */
  openvpn?: { config?: string; extraArgs?: string };
  /** config: a path in the container; empty = the first *.conf in connector/<name>/conf/ */
  wireguard?: { config?: string };
  /** config: a path in the container; empty = the first *.conf (swanctl.conf) in connector/<name>/conf/ */
  ipsec?: { config?: string };
  /** bearer token MulVCM uses for the agent's API */
  agent: { token: string };
  /**
   * DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS only, removed otherwise: the agent runs node-terminal with
   * this token; allowOrigin = the only web-terminal page it accepts
   */
  terminal?: { token: string; allowOrigin?: string };
  /** ping/curl through the tunnel; misses in a row stop the container (src/keepalive.ts) */
  keepalive?: KeepAlive;
  /** DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION only: microsocks + the API on the network */
  proxyTun?: boolean;
  verbose?: boolean;
}

export const CONNECTOR_DIR = "connector";
export const CREDS_DIR = "creds";
/** certs/: the one self-signed certificate every connector's nginx serves (certs.ts) */
export const CERTS_DIR = "certs";

/** container ports the modules publish */
export const NGINX_CPORT = 443;
export const TERMINAL_CPORT = 7022;
export const SOCKS_CPORT = 1080;

const LINE_RE = /^(?:(.+):)?(\d{1,5}):(\d{1,5})(?:\/(tcp|udp))?$/;

/** The host port of the first line publishing container port cport (tcp); 0 = none. */
export function hostPortFor(c: ConnFile, cport: number): number {
  for (const line of c.ports.publish) {
    const m = LINE_RE.exec(line.trim());
    if (m && Number(m[3]) === cport && (m[4] ?? "tcp") === "tcp") return Number(m[2]);
  }
  return 0;
}

/** Without the lines that publish container port cport. */
export function withoutCport(list: string[], cport: number): string[] {
  return list.filter((line) => {
    const m = LINE_RE.exec(line.trim());
    return !(m && Number(m[3]) === cport);
  });
}

/** Older files: ports.http / socks / terminal numbers, read into publish lines. */
function portsFrom(raw: unknown): { publish: string[] } {
  const p = (raw ?? {}) as { publish?: unknown; http?: unknown; socks?: unknown; terminal?: unknown };
  const list = Array.isArray(p.publish) ? p.publish.map(String) : [];
  const has = (cport: number) => hostPortFor({ ports: { publish: list } } as ConnFile, cport) > 0;
  const http = Number(p.http) || 0;
  if (!Array.isArray(p.publish) && http) list.push(`${PROXY_TUN ? "0.0.0.0" : "127.0.0.1"}:${http}:${NGINX_CPORT}`);
  const socks = Number(p.socks) || 0;
  if (socks && !has(SOCKS_CPORT)) list.push(`0.0.0.0:${socks}:${SOCKS_CPORT}`);
  const term = Number(p.terminal) || 0;
  if (term && !has(TERMINAL_CPORT)) list.push(`127.0.0.1:${term}:${TERMINAL_CPORT}`);
  return { publish: list };
}

/** true when the file on disk still has the old http / socks / terminal keys. */
export function hasLegacyPorts(rel: string): boolean {
  try {
    const p = JSON.parse(fsSync.readFileSync(resolveSafe(rel), "utf8"))?.ports ?? {};
    return "http" in p || "socks" in p || "terminal" in p;
  } catch {
    return false;
  }
}

export function connRel(slug: string): string {
  return `${CREDS_DIR}/${slug}.json`;
}

/** creds/<slug>.json -> <slug> */
export function slugOf(rel: string): string {
  return rel.slice(rel.lastIndexOf("/") + 1).replace(/\.json$/, "");
}

export function newAgentToken(): string {
  return randomBytes(24).toString("base64url");
}

function vpnType(v: unknown): VpnType {
  return v === "openvpn" || v === "wireguard" || v === "ipsec" ? v : "openconnect";
}

/** A parsed connection file, or null when it is missing or is not one. */
export function readConnSync(rel: string): ConnFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fsSync.readFileSync(resolveSafe(rel), "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || !("type" in raw)) return null;
  const c = raw as Partial<ConnFile>;
  return {
    ...c,
    name: String(c.name ?? slugOf(rel)),
    type: vpnType(c.type),
    container: String(c.container ?? ""),
    ports: portsFrom(c.ports),
    otp: { ...c.otp, enabled: c.otp?.enabled !== false },
    agent: { token: String(c.agent?.token ?? "") },
  } as ConnFile;
}

/** Drop what does not belong to the connection's type, in a stable key order. */
export function tidy(c: ConnFile): ConnFile {
  const out: ConnFile = {
    name: c.name,
    type: c.type,
    container: c.container,
    // a module that is off takes its line with it
    ports: {
      publish: [c.ports.publish]
        .map((l) => (PROXY_TUN ? l : withoutCport(l, SOCKS_CPORT)))
        .map((l) => (TERMINALS ? l : withoutCport(l, TERMINAL_CPORT)))[0],
    },
    ...(c.auth && (c.auth.user || c.auth.password) ? { auth: c.auth } : {}),
    otp: {
      enabled: c.otp.enabled,
      ...(c.otp.enabled && c.otp.secret ? { secret: c.otp.secret } : {}),
      ...(c.type === "openvpn" ? { manual: c.otp.manual !== false } : {}),
    },
  } as ConnFile;
  if (c.type === "openconnect") {
    const oc = c.openconnect ?? { server: "" };
    out.openconnect = {
      server: oc.server ?? "",
      protocol: oc.protocol || "anyconnect",
      authgroup: oc.authgroup ?? "",
      servercert: oc.servercert ?? "",
      extraArgs: oc.extraArgs ?? "",
    };
  } else if (c.type === "openvpn") {
    out.openvpn = { config: c.openvpn?.config ?? "", extraArgs: c.openvpn?.extraArgs ?? "" };
  } else if (c.type === "ipsec") {
    out.ipsec = { config: c.ipsec?.config ?? "" };
  } else {
    out.wireguard = { config: c.wireguard?.config ?? "" };
  }
  if (c.verbose) out.verbose = true;
  if (c.keepalive?.method) out.keepalive = c.keepalive;
  out.agent = { token: c.agent.token || newAgentToken() };
  // isolation is off: the agent runs microsocks and opens its API to the network
  if (PROXY_TUN) out.proxyTun = true;
  // the module is off: the section goes, so the agent starts no shell server
  if (TERMINALS) {
    out.terminal = {
      token: c.terminal?.token || newAgentToken(),
      allowOrigin: new URL(WEB_TERMINAL_URL).origin,
    };
  }
  return out;
}

/**
 * Write the whole file (mode 600). Written in place rather than renamed over, so the
 * single-file bind mount in the running container keeps seeing it.
 */
export async function writeConn(rel: string, c: ConnFile): Promise<ConnFile> {
  const t = tidy(c);
  await writeText(rel, `${JSON.stringify(t, null, 2)}\n`);
  return t;
}

/** Every creds/*.json that describes a connection, sorted by file name. */
export function listConns(): { slug: string; rel: string; conn: ConnFile }[] {
  let files: string[];
  try {
    files = fsSync.readdirSync(resolveSafe(CREDS_DIR));
  } catch {
    return [];
  }
  const out: { slug: string; rel: string; conn: ConnFile }[] = [];
  for (const f of files.sort()) {
    if (!f.endsWith(".json")) continue;
    const rel = `${CREDS_DIR}/${f}`;
    const conn = readConnSync(rel);
    if (conn) out.push({ slug: f.slice(0, -5), rel, conn });
  }
  return out;
}

// ------------------------------------------------------------ from the old .env

/** creds/<name>.env (OC_* keys) as a connection file. */
export function connFromEnv(env: Record<string, string>, slug: string): ConnFile {
  const type = vpnType(env.VPN_TYPE);
  return tidy({
    name: env.OC_NAME || slug,
    type,
    container: env.OC_CONTAINER || `VPN-${env.OC_NAME || slug}`,
    ports: portsFrom({ socks: Number(env.OC_SOCKS_PORT) || 0, http: Number(env.OC_HTTP_PORT) || 0 }),
    auth: { user: env.OC_USER ?? "", password: env.OC_PASSWORD ?? "" },
    otp: { enabled: env.OC_HAS_OTP !== "0", secret: env.OC_OTP_SECRET ?? "", manual: env.OVPN_OTP_MANUAL !== "0" },
    openconnect: {
      server: env.OC_SERVER ?? "",
      protocol: env.OC_PROTOCOL,
      authgroup: env.OC_AUTHGROUP,
      servercert: env.OC_SERVERCERT,
      extraArgs: env.OC_EXTRA_ARGS,
    },
    openvpn: { config: env.OVPN_CONFIG, extraArgs: env.OC_EXTRA_ARGS },
    wireguard: { config: env.WG_CONFIG },
    agent: { token: "" },
    verbose: env.OC_VERBOSE === "1",
  });
}

/**
 * Connections made before creds/*.json kept their settings in creds/<name>.env. Turn
 * each into creds/<name>.json and delete the .env. A .json already there wins and the
 * .env is left alone. Returns what was converted.
 */
export async function migrateEnvCreds(): Promise<string[]> {
  let files: string[];
  try {
    files = await fs.readdir(resolveSafe(CREDS_DIR));
  } catch {
    return [];
  }
  const done: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".env")) continue;
    const slug = f.slice(0, -4);
    const envRel = `${CREDS_DIR}/${f}`;
    const env = parseEnv(await fs.readFile(resolveSafe(envRel), "utf8").catch(() => ""));
    if (!("OC_SERVER" in env)) continue; // not a connection
    if (fsSync.existsSync(resolveSafe(connRel(slug)))) continue;
    await writeConn(connRel(slug), connFromEnv(env, slug));
    await fs.rm(resolveSafe(envRel));
    done.push(`${envRel} -> ${connRel(slug)}`);
  }
  return done;
}
