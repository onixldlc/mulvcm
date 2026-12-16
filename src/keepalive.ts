import { isIP } from "node:net";
import { HttpError } from "./util.js";

/**
 * keepalive in creds/<name>.json: the agent pings or curls one target through the
 * tunnel, so an idle VPN is never dropped for idling, and N misses in a row mean the
 * tunnel is gone: the agent exits and the container stops (agent/keepalive.go).
 * Only these two probes exist and the agent builds their command line itself; the
 * target is checked here with the same rules as in the agent, so a bad one is refused
 * at save time instead of turning the probe off later.
 */
export interface KeepAlive {
  method: "ping" | "curl";
  /** ping: host name or IP; curl: http(s)://host[:port][/path] */
  target: string;
  /** seconds between probes, 10..300 (agent default 30) */
  every?: number;
  /** misses in a row that count as a lost tunnel, 1..10 (agent default 3) */
  fails?: number;
}

const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function validHost(h: string): boolean {
  if (isIP(h)) return true;
  h = h.replace(/\.$/, "");
  return h.length > 0 && h.length <= 253 && h.split(".").every((l) => LABEL.test(l));
}

function bad(msg: string): never {
  throw new HttpError(400, `keep alive: ${msg}`);
}

/** null = off. Throws a 400 for anything the agent would refuse. */
export function checkKeepalive(v: unknown): KeepAlive | null {
  if (v == null || v === false) return null;
  if (typeof v !== "object") bad("expected {method, target}");
  const o = v as Record<string, unknown>;
  const method = String(o.method ?? "");
  if (!method || method === "off") return null;
  const target = String(o.target ?? "").trim();
  if (method === "ping") {
    if (!validHost(target)) bad(`ping needs a host name or IP, not "${target}"`);
  } else if (method === "curl") {
    let u: URL;
    try {
      u = new URL(target);
    } catch {
      bad(`curl needs a URL like https://10.0.0.1/ , not "${target}"`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") bad("curl: only http:// or https://");
    if (u.username || u.password || u.search || u.hash || target.includes("?") || target.includes("#")) {
      bad("curl: only scheme, host, port and path (no user:password@, ?query or #fragment)");
    }
    // URL keeps the brackets of an IPv6 host
    if (!validHost(u.hostname.replace(/^\[(.*)\]$/, "$1"))) bad(`curl: "${u.hostname}" is not a host name or IP`);
  } else {
    bad(`method "${method}": only ping or curl`);
  }
  const out: KeepAlive = { method, target };
  const every = Number(o.every);
  if (every) out.every = Math.min(300, Math.max(10, Math.round(every)));
  const fails = Number(o.fails);
  if (fails) out.fails = Math.min(10, Math.max(1, Math.round(fails)));
  return out;
}
