import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const PORT = Number(process.env.PORT ?? 8080);
export const HOST = process.env.HOST ?? "0.0.0.0";
export const WORKSPACE = path.resolve(process.env.WORKSPACE ?? "./workspace");
export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "./data");
export const STATIC_DIR = path.resolve(process.env.STATIC_DIR ?? path.join(here, "..", "web"));
/** CLI used for `exec`, `ps`, `build` (docker or podman). */
export const DOCKER_BIN = process.env.DOCKER_BIN ?? "docker";
/** Command prefix for compose, e.g. "docker compose" or "podman-compose". */
/**
 * RUNNER: what runs the connectors, docker (default, also when empty) or podman. With
 * podman every bind mount in the generated services/docker-compose.yml gets ",z"
 * (SELinux shared label), so it never has to be added by hand.
 */
export const RUNNER = ((v) => {
  if (v === "" || v === "docker") return "docker";
  if (v === "podman") return "podman";
  console.warn(`RUNNER="${v}" ignored: docker or podman; using docker`);
  return "docker";
})((process.env.RUNNER ?? "").trim().toLowerCase());
export const COMPOSE_CMD = (process.env.COMPOSE_CMD ?? `${DOCKER_BIN} compose`).split(/\s+/).filter(Boolean);
/** "auto" = generate once, persist in DATA_DIR/token, print the login link on start. */
export const TOKEN_SETTING = process.env.TOKEN ?? "auto";
/**
 * MulVCM's own image: it carries the agent (/app/agent/mulvcm-agent), and every
 * connector Dockerfile copies it out with COPY --from. The compose files set it.
 */
export const MULVCM_IMAGE = process.env.MULVCM_IMAGE || "ghcr.io/onixldlc/mulvcm:latest";
// ---------------------------------------------------------- dangerous modules
//
// OFF unless the variable is exactly "true". It is in no compose file on purpose: you
// add it yourself, from the README. A VPN is there to keep
// networks apart; a shell in each one, reachable from one browser page, joins them
// again — whoever gets that page (or a node token) is inside every VPN at once.
export const TERMINAL_VAR = "DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS";
function dangerous(name: string): boolean {
  const v = process.env[name];
  if (v && v !== "true") console.warn(`mulvcm: ${name}=${v} is not "true"; it stays OFF`);
  return v === "true";
}
/**
 * DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS — one switch for both: node-terminal
 * (github.com/onixldlc/node-terminal) in every connector, a shell inside each VPN, and
 * web-terminal (github.com/onixldlc/web-terminal), the browser side, which MulVCM runs
 * itself and shows in a Terminal tab.
 */
export const TERMINALS = dangerous(TERMINAL_VAR);
/** the image connectors copy the static node-terminal binary out of */
export const NODE_TERMINAL_IMAGE = process.env.NODE_TERMINAL_IMAGE || "ghcr.io/onixldlc/node-terminal:v0.2.0r1";
export const WEB_TERMINAL_IMAGE = process.env.WEB_TERMINAL_IMAGE || "ghcr.io/onixldlc/web-terminal:v0.2.0";
/** host port web-terminal is published on (127.0.0.1 only) */
export const WEB_TERMINAL_PORT = Number(process.env.WEB_TERMINAL_PORT) || 8443;
/** where the browser opens web-terminal; its origin is the only one node-terminals accept */
export const WEB_TERMINAL_URL = process.env.WEB_TERMINAL_URL || `https://localhost:${WEB_TERMINAL_PORT}/`;
export const WEB_TERMINAL_CONTAINER = "mulvcm-web-terminal";

/**
 * DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION — off (the default), every connector
 * is on a network of its own, runs no proxy, publishes nginx on 127.0.0.1 only and
 * answers MulVCM only through `docker exec`: nothing in one VPN can reach another.
 * On: the old shared setup — microsocks (SOCKS5 into each VPN, on a host port), one
 * network for all connectors and MulVCM, nginx on every host address.
 */
export const PROXY_TUN_VAR = "DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION";
export const PROXY_TUN = dangerous(PROXY_TUN_VAR);

/**
 * Extra names for the shared nginx certificate, comma separated: domains (wildcards
 * like *.vcm.example.com work) or IPs. Always included: localhost, mulvcm, 127.0.0.1.
 */
export const CERT_HOSTS = (process.env.CERT_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

/** Network MulVCM and every connector join, so MulVCM reaches each agent by container name. */
export const AGENT_NETWORK = process.env.AGENT_NETWORK ?? "mulvcm";
/** Port the agent's API listens on inside a connector. */
export const AGENT_PORT = 7070;
