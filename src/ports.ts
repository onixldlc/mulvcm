import { execFile } from "node:child_process";
import { DOCKER_BIN, PROXY_TUN, TERMINALS, WEB_TERMINAL_CONTAINER, WEB_TERMINAL_PORT } from "./config.js";
import { listConns, type ConnFile } from "./connfile.js";
import { defaultContainer } from "./scaffold.js";
import { HttpError } from "./util.js";

/**
 * Host ports. A connection either lets MulVCM pick nginx's port (ports.http, published
 * on 127.0.0.1) or lists its own mappings in ports.publish, compose's short syntax:
 * "[ip:]hostPort:containerPort[/tcp|/udp]". Only the host side can clash; the container
 * side belongs to that connector alone.
 */

export interface Mapping {
  /** "0.0.0.0" when the entry names no address */
  ip: string;
  host: number;
  container: number;
  proto: "tcp" | "udp";
}

/** One host port somebody holds, and who. */
export interface UsedPort {
  ip: string;
  port: number;
  proto: "tcp" | "udp";
  /** a connection's name, "web-terminal", or a container from docker ps */
  owner: string;
  /** the connection's creds/<name>.json, when it is one */
  rel?: string;
}

const ENTRY_RE = /^(?:(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:.]+\]):)?(\d{1,5}):(\d{1,5})(?:\/(tcp|udp))?$/;

/** Parse one ports.publish line; null when it is not "[ip:]host:container[/proto]". */
export function parseMapping(entry: string): Mapping | null {
  const m = ENTRY_RE.exec(entry.trim());
  if (!m) return null;
  const host = Number(m[2]);
  const container = Number(m[3]);
  if (!host || host > 65535 || !container || container > 65535) return null;
  if (m[1] && !m[1].startsWith("[") && m[1].split(".").some((o) => Number(o) > 255)) return null;
  return { ip: m[1] ?? "0.0.0.0", host, container, proto: (m[4] as "tcp" | "udp") ?? "tcp" };
}

/** The same host port, protocol and an overlapping address (0.0.0.0 / [::] overlap all). */
export function clashes(a: { ip: string; port: number; proto: string }, b: { ip: string; port: number; proto: string }): boolean {
  const any = (ip: string) => ip === "0.0.0.0" || ip === "[::]" || ip === "::";
  return a.port === b.port && a.proto === b.proto && (a.ip === b.ip || any(a.ip) || any(b.ip));
}

/** What a connection publishes on the host, as compose will write it. */
export function hostPortsOf(conn: ConnFile): { ip: string; port: number; proto: "tcp" | "udp" }[] {
  const out: { ip: string; port: number; proto: "tcp" | "udp" }[] = [];
  if (conn.ports.publish) {
    for (const e of conn.ports.publish) {
      const m = parseMapping(e);
      if (m) out.push({ ip: m.ip, port: m.host, proto: m.proto });
    }
  } else if (conn.ports.http) {
    out.push({ ip: PROXY_TUN ? "0.0.0.0" : "127.0.0.1", port: conn.ports.http, proto: "tcp" });
  }
  if (PROXY_TUN && conn.ports.socks) out.push({ ip: "0.0.0.0", port: conn.ports.socks, proto: "tcp" });
  if (TERMINALS && conn.ports.terminal) out.push({ ip: "127.0.0.1", port: conn.ports.terminal, proto: "tcp" });
  return out;
}

/** Host port numbers the other connections hold, for MulVCM's own picks. */
export function heldByOthers(except?: string): number[] {
  return listConns()
    .filter((x) => x.rel !== except)
    .flatMap((x) => hostPortsOf(x.conn).map((p) => p.port));
}

/** docker ps' "0.0.0.0:18080->443/tcp, [::]:18080->443/tcp" as host ports; [] without an engine. */
function dockerPorts(): Promise<UsedPort[]> {
  return new Promise((resolve) => {
    execFile(DOCKER_BIN, ["ps", "--format", "{{.Names}}\t{{.Ports}}"], { timeout: 5_000 }, (err, stdout) => {
      if (err) return resolve([]);
      const out: UsedPort[] = [];
      for (const line of stdout.split("\n")) {
        const [owner, ports] = line.split("\t");
        if (!owner || !ports) continue;
        for (const m of ports.matchAll(/(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]*\]|::):(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/(tcp|udp)/g)) {
          const from = Number(m[2]);
          const to = Number(m[3] ?? m[2]);
          for (let p = from; p <= to && p - from < 1000; p++) out.push({ ip: m[1], port: p, proto: m[4] as "tcp" | "udp", owner });
        }
      }
      resolve(out);
    });
  });
}

/**
 * Every host port in use: by the connections' files, the web-terminal, and whatever the
 * engine reports running. except leaves one connection out (the one being edited).
 */
export async function usedPorts(except?: string): Promise<UsedPort[]> {
  const out: UsedPort[] = [];
  const mine = new Set<string>();
  for (const { slug, rel, conn } of listConns()) {
    const container = conn.container || defaultContainer(slug);
    if (rel === except) {
      mine.add(container);
      continue;
    }
    for (const p of hostPortsOf(conn)) out.push({ ...p, owner: conn.name || slug, rel });
  }
  if (TERMINALS) out.push({ ip: "127.0.0.1", port: WEB_TERMINAL_PORT, proto: "tcp", owner: "web-terminal" });
  // anything else holding a port; the edited connection's own container is not a clash
  for (const p of await dockerPorts()) {
    if (mine.has(p.owner) || p.owner === WEB_TERMINAL_CONTAINER) continue;
    if (!out.some((o) => o.port === p.port && o.proto === p.proto)) out.push(p);
  }
  return out;
}

/**
 * Clean and check a ports.publish list from the form: every line parses, no line takes a
 * host port another line or anything else already holds. Throws a 400 naming the holder.
 */
export async function checkPublish(list: unknown, selfRel?: string): Promise<string[]> {
  if (!Array.isArray(list)) throw new HttpError(400, "publish must be a list of \"[ip:]host:container\" lines");
  const lines = list.map((x) => String(x).trim()).filter(Boolean);
  const used = await usedPorts(selfRel);
  const seen: Mapping[] = [];
  for (const line of lines) {
    const m = parseMapping(line);
    if (!m) throw new HttpError(400, `port "${line}": write it as [ip:]hostPort:containerPort, e.g. 127.0.0.1:8443:443`);
    const mine = { ip: m.ip, port: m.host, proto: m.proto };
    const dup = seen.find((s) => clashes(mine, { ip: s.ip, port: s.host, proto: s.proto }));
    if (dup) throw new HttpError(400, `port "${line}": host port ${m.host} is listed twice`);
    const held = used.find((u) => clashes(mine, u));
    if (held) throw new HttpError(409, `port "${line}": host port ${m.host}/${m.proto} is already used by ${held.owner} (${held.ip}:${held.port}) — pick another`);
    seen.push(m);
  }
  return lines;
}
