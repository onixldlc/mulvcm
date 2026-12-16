import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { AGENT_NETWORK, AGENT_PORT, MULVCM_IMAGE, PROXY_TUN, NODE_TERMINAL_IMAGE, TERMINALS, WEB_TERMINAL_CONTAINER, WEB_TERMINAL_IMAGE, WEB_TERMINAL_PORT } from "./config.js";
import { CERTS_DIR, CONNECTOR_DIR, CREDS_DIR, connRel, listConns, migrateEnvCreds, newAgentToken, readConnSync, slugOf, tidy, writeConn, type ConnFile } from "./connfile.js";
import { mkdirOwned, remove as removeFile, resolveSafe, writeText } from "./files.js";
import type { Profile, ProfileStore, VpnType } from "./store.js";
import { HttpError } from "./util.js";
import { CERT_FILE, renewCert } from "./certs.js";
import { checkPublish, clashes, heldByOthers, usedPorts } from "./ports.js";
import { checkKeepalive } from "./keepalive.js";

/**
 * MulVCM owns the files of every connection:
 *
 *   connector/<name>/Docker/Dockerfile     the client + microsocks + nginx on Debian
 *   connector/<name>/Docker/entrypoint.sh  the container's command: hands over to the agent
 *   creds/<name>.json                    the connection — the source of truth
 *   docker-compose.yml                   one service per connection, generated from the .jsons
 *
 * Creating or editing a connection in the VPNs tab rewrites the connector folder and
 * the compose file, so hand edits there do not survive the next save. The .json is
 * read, changed and written back whole; nginx/ and conf/ are never touched.
 */

export const COMPOSE_FILE = "docker-compose.yml";
/** project name of the generated compose file; MulVCM labels the network with it */
export const COMPOSE_PROJECT = "mulvcm-connections";
/**
 * Folders inside a connector that regeneration leaves alone: nginx holds config no
 * generator could guess, conf holds the config file you were handed (connect.ovpn or
 * connect.conf). Both are mounted into the container as they are. openvpn/ and
 * wireguard/ are where that file lived before conf/; they are only ever emptied by the
 * move into conf/, never deleted with something still in them.
 */
const KEEP_DIRS = ["nginx", "conf", "openvpn", "wireguard"];
/** connector/<name>/conf: the .ovpn or wg .conf, mounted read-only on CONF_MOUNT */
const CONF_DIR = "conf";
const CONF_MOUNT = "/etc/mulvcm/conf";
/** certs/ in the workspace, read-only: nginx's certificate, shared by every connector */
const CERT_MOUNT = "/etc/nginx/ssl";
/** where the agent reads creds/<name>.json */
const CONN_MOUNT = "/etc/mulvcm/connection.json";
const SOCKS_PORT_BASE = 12080;
const HTTP_PORT_BASE = 18080;
/** DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS: node-terminal (container :7022), published on 127.0.0.1 only */
const TERMINAL_PORT_BASE = 17022;
const TERMINAL_PORT = 7022;

export interface ConnectorInput {
  name?: string;
  /** openconnect (the default), openvpn (a .ovpn config) or wireguard (a wg .conf). */
  type?: VpnType;
  /** openvpn: the .ovpn itself or base64 of it, saved as conf/connect.ovpn. */
  ovpnConfig?: string;
  /** wireguard: the wg-quick .conf itself or base64 of it, saved as conf/connect.conf. */
  wgConfig?: string;
  /** ipsec: the swanctl.conf itself (connections { } + secrets { }) or base64 of it, saved as conf/swanctl.conf. */
  ipsecConfig?: string;
  /** openvpn: the one-time code goes next to the password, in one attempt. */
  manualOtp?: boolean;
  server?: string;
  protocol?: string;
  container?: string;
  user?: string;
  password?: string;
  /** true = the server asks for a one-time code. */
  hasOtp?: boolean;
  /**
   * TOTP seed (base32 or an otpauth:// link). With OTP on, the agent generates the
   * code from it instead of asking a human. Empty on an edit = keep the stored one.
   */
  otpSecret?: string;
  /** credential input switched off: drop the stored password too */
  clearPassword?: boolean;
  /**
   * the host ports to publish, compose lines ("127.0.0.1:8443:443"), instead of the one
   * MulVCM picks for nginx; null = go back to MulVCM's; absent on an edit = unchanged
   */
  publish?: string[] | null;
  /** ping or curl one target through the tunnel; null/"off" = none; absent on an edit = unchanged */
  keepalive?: { method: string; target: string; every?: number; fails?: number } | null;
}

export interface ConnectorResult {
  /** lowercase form used for the folder, the .json, the compose service and the image */
  name: string;
  type: VpnType;
  /** the name as it was typed, shown in the VPNs tab */
  label: string;
  container: string;
  dir: string;
  connFile: string;
  socksPort: number;
  httpPort: number;
  /** the user's own port lines, when the connection has them */
  publish?: string[];
  files: string[];
  profileId: string;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}[A-Za-z0-9]$/;

/**
 * Folder, .json, compose service and image name of a connection. Docker image
 * references must be lowercase, so "Corp-VPN" becomes "corp-vpn" on disk while the
 * name you typed is kept in the .json's "name" and is what the VPNs tab shows. Two
 * names that differ only in case are therefore the same connection, which is what you
 * want: "Corp" and "corp" would otherwise fight over one image.
 */
export function slugify(name: string): string {
  return name.trim().toLowerCase();
}

/** Container name used when the form leaves it empty. */
export function defaultContainer(name: string): string {
  return `VPN-${name}`;
}

// ------------------------------------------------------------------ Dockerfile

/** What each type installs next to nginx, microsocks and the agent. */
const CLIENT: Record<VpnType, { label: string; packages: string; conf?: string }> = {
  openconnect: { label: "openconnect", packages: "openconnect vpnc-scripts" },
  openvpn: { label: "openvpn", packages: "openvpn iptables", conf: "connect.ovpn" },
  // wireguard-go is the fallback for hosts without the wireguard kernel module
  wireguard: { label: "wireguard", packages: "wireguard-tools wireguard-go openresolv iptables", conf: "connect.conf" },
  // charon (the IKE daemon) run by the agent itself, driven with swanctl; the extra
  // plugins carry EAP (mschapv2, identity, …) that FortiGate / Windows-style gateways use
  ipsec: { label: "strongSwan IPsec", packages: "strongswan-swanctl strongswan-charon libcharon-extra-plugins libstrongswan-extra-plugins iptables", conf: "swanctl.conf" },
};

function dockerfile(name: string, container: string, type: VpnType): string {
  const c = CLIENT[type];
  return `# ${name} — ${c.label}${PROXY_TUN ? " + microsocks" : ""} + nginx on Debian, run by mulvcm-agent.
#
# Built from connector/${name}/ as the context:
#   Docker/Dockerfile     this file
#   Docker/entrypoint.sh  the container's command (under tini): execs mulvcm-agent
#   nginx/                your own config, mounted at run time (never baked in)${
    c.conf
      ? `
#   conf/${c.conf.padEnd(15)} your ${type === "openvpn" ? ".ovpn" : type === "ipsec" ? "swanctl.conf" : "wg .conf"}, mounted at run time (never baked in)`
      : ""
  }
#
# mulvcm-agent (under tini) keeps nginx (:443)${PROXY_TUN ? " and microsocks (SOCKS5, :1080)" : ""} running in the
# tunnel's network namespace, brings the VPN up and answers MulVCM on :${AGENT_PORT}${PROXY_TUN ? "" : " (loopback\n# only: MulVCM comes in with docker exec)"}.
# The connection itself is creds/${name}.json, mounted on ${CONN_MOUNT}. By hand:
#
#   docker exec ${container} mulvcm-agent ctl status
#   docker exec ${container} mulvcm-agent ctl up | down | otp <code> | logs -f | reload
#
# Generated by MulVCM: saving this connection in the VPNs tab overwrites this file.
${PROXY_TUN ? MICROSOCKS_STAGE : ""}# mulvcm-agent: built into MulVCM's own image (agent/ in its repo); taken from there
FROM ${MULVCM_IMAGE} AS agent

# quick-gotp: the agent makes the one-time code from otp.secret with it (--temp --one-time)
FROM docker.io/library/golang:1.23-bookworm AS gotp
RUN git clone --depth 1 https://github.com/onixldlc/quick-gotp.git /src/quick-gotp
WORKDIR /src/quick-gotp
RUN CGO_ENABLED=0 go build -o /out/quick-gotp .

FROM docker.io/library/debian:12-slim
# curl stays: MulVCM reaches this container only through docker exec (mulvcm-agent ctl,
# or curl to 127.0.0.1), never over a network, which would join it to every VPN
RUN apt-get update \\
 && apt-get install -y --no-install-recommends \\
      ${c.packages} nginx iproute2 iputils-ping dnsutils procps curl ca-certificates tini${TERMINALS ? " openssh-client lrzsz less" : ""} \\
 && rm -rf /var/lib/apt/lists/*
${PROXY_TUN ? "COPY --from=microsocks /usr/local/bin/microsocks /usr/local/bin/microsocks\n" : ""}COPY --from=gotp /out/quick-gotp /usr/local/bin/quick-gotp
COPY --from=agent /app/agent/mulvcm-agent /usr/local/bin/mulvcm-agent
${TERMINALS ? terminalStage() : ""}# nginx/default.conf (mounted on conf.d) is the default server, not Debian's site
RUN rm -f /etc/nginx/sites-enabled/default
COPY Docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
${PROXY_TUN ? `EXPOSE ${AGENT_PORT}\n` : ""}ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
`;
}

/** DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION only: microsocks, built from source */
const MICROSOCKS_STAGE = `# DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION=true is set on MulVCM: microsocks,
# a SOCKS5 proxy into this VPN, published on a host port
FROM docker.io/library/debian:12-slim AS microsocks
RUN apt-get update \\
 && apt-get install -y --no-install-recommends ca-certificates git build-essential \\
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 https://github.com/rofl0r/microsocks.git /src/microsocks \\
 && make -C /src/microsocks \\
 && make -C /src/microsocks install

`;

/**
 * Only with DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS. The static binary from node-terminal's own image
 * (like microsocks from its stage) and the unprivileged user its shells run as; the
 * agent starts it.
 */
function terminalStage(): string {
  return `# DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS=true is set on MulVCM: node-terminal
# hands out shells INSIDE this VPN to anyone with its token (creds/<name>.json, terminal)
COPY --from=${NODE_TERMINAL_IMAGE} /usr/local/bin/node-terminal /usr/local/bin/node-terminal
RUN useradd -m -u 1000 -s /bin/bash terminal
`;
}

/**
 * connector/<name>/nginx/default.conf, written once into an empty nginx/: nginx's own
 * default server (the welcome page, on :443 with the entrypoint's self-signed
 * certificate), plus a commented reverse-proxy example.
 * The image drops Debian's sites-enabled/default, so this is the only server.
 */
const NGINX_DEFAULT = `# Written by MulVCM. Kept up to date only while it is exactly this text: change one
# byte (or delete it) and MulVCM never touches it again. Delete nginx/ to get it back.
# Mounted on /etc/nginx/conf.d, so every *.conf here is loaded. nginx runs in the
# VPN's network namespace and reaches whatever the tunnel reaches; reload after an edit:
#   docker exec <container> mulvcm-agent ctl reload

server {
    listen 443 ssl default_server;

    # self-signed, one for every connector: MulVCM makes it fresh on each of its own
    # starts in certs/ of its workspace. For your own certificate, put it somewhere
    # else (that folder is overwritten) and point these at it.
    ssl_certificate     ${CERT_MOUNT}/mulvcm.crt;
    ssl_certificate_key ${CERT_MOUNT}/mulvcm.key;
    server_name _;

    root /var/www/html;
    index index.html index.htm index.nginx-debian.html;

    location / {
        try_files $uri $uri/ =404;
    }

    # Example: publish a service behind the VPN on this port instead.
    # nginx resolves names with Docker's DNS; for names that only exist behind
    # the VPN, point a resolver at the VPN's DNS and use a variable:
    #
    # resolver 10.8.0.1 valid=30s;
    # set $upstream http://kibana.corp.internal:5601;
    #
    # location / {
    #     proxy_pass $upstream;
    #     proxy_set_header Host $host;
    #     proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    #     proxy_set_header X-Forwarded-Proto $scheme;
    #     proxy_http_version 1.1;
    #     proxy_set_header Upgrade $http_upgrade;
    #     proxy_set_header Connection "upgrade";
    # }
}

# Example: one site per name on the same port, each in a file of its own
# (kibana.conf, …). No ssl_certificate lines needed: the agent makes a self-signed
# certificate for every server_name (covering its subdomains too) and nginx picks it by
# the requested name. Saving a file here reloads nginx by itself.
#
# server {
#     listen 443 ssl;
#     server_name kibana.example.com;
#     location / {
#         proxy_pass http://10.0.0.5:5601;
#         proxy_set_header Host $host;
#     }
# }
`;

/** Docker/entrypoint.sh — the same for every type; the agent reads the type from the .json. */
function entrypoint(name: string): string {
  return `#!/bin/sh
# ${name} — the container's command, run under tini (which reaps orphans).
# Generated by MulVCM: saving this connection in the VPNs tab overwrites this file.
#
# mulvcm-agent does the work: microsocks, nginx, the VPN client, the API on :${AGENT_PORT}.
# Anything given as the command runs instead of it, for debugging:
#
#   docker run --rm -it --entrypoint /usr/local/bin/entrypoint.sh <image> sh
set -e

if [ "$#" -gt 0 ] && [ "$1" != run ]; then
  exec "$@"
fi

# nginx serves :443 with the certificate MulVCM makes for all connectors (certs/)
if [ ! -f ${CERT_MOUNT}/mulvcm.crt ]; then
  echo "entrypoint: no ${CERT_MOUNT}/mulvcm.crt (certs/ of MulVCM's workspace); nginx will not start until MulVCM has made one" >&2
fi

if [ ! -f ${CONN_MOUNT} ]; then
  echo "entrypoint: ${CONN_MOUNT} is not mounted; the agent waits for MulVCM to send the connection" >&2
fi

exec /usr/local/bin/mulvcm-agent run
`;
}

// --------------------------------------------------------------------- compose

interface Conn {
  name: string;
  type: VpnType;
  container: string;
  socksPort: number;
  httpPort: number;
  /** the user's own port lines; replaces the httpPort mapping when set */
  publish?: string[];
  /** 0 = no node-terminal */
  terminalPort: number;
  hasOtp: boolean;
  /** codes come from otp.secret, so it can log in unattended */
  otpSecret: boolean;
}

/** Every creds/*.json that describes a connection. */
function connections(): Conn[] {
  return listConns().map(({ slug, conn }) => ({
    name: slug,
    type: conn.type,
    container: conn.container || defaultContainer(slug),
    socksPort: PROXY_TUN ? conn.ports.socks ?? 0 : 0,
    httpPort: conn.ports.http,
    publish: conn.ports.publish,
    terminalPort: TERMINALS && conn.terminal ? conn.ports.terminal ?? 0 : 0,
    hasOtp: conn.otp.enabled,
    otpSecret: !!conn.otp.secret,
  }));
}

function serviceBlock(c: Conn): string {
  // An OTP connection without a secret cannot log in unattended, so a restart policy
  // would only spin the container against a server asking for a code nobody is typing.
  const restart = c.hasOtp && !c.otpSecret ? '"no"' : "unless-stopped";
  const sysctls = [
    // wg-quick sets this for a full tunnel (AllowedIPs 0.0.0.0/0), and /proc/sys is
    // read-only inside a container, so compose sets it instead
    ...(c.type === "wireguard" ? ["net.ipv4.conf.all.src_valid_mark=1"] : []),
    // node-terminal's shells (uid/gid 1000) may ping without raw sockets. Only that gid:
    // rootless podman maps a few groups into the container, and a range reaching past
    // them ("0 2147483647") makes the kernel refuse the write (EINVAL), so crun cannot
    // start the container at all
    ...(c.terminalPort ? ["net.ipv4.ping_group_range=1000 1000"] : []),
  ];
  const block = `  ${c.name}:
    build:
      context: ./${CONNECTOR_DIR}/${c.name}
      dockerfile: Docker/Dockerfile
    # never published, so no image name: built on every up, unchanged layers from cache
    pull_policy: build
    container_name: ${c.container}
    cap_add: [NET_ADMIN]
    devices: ["/dev/net/tun:/dev/net/tun"]
    volumes:
      # the connection: settings, credentials and the agent's token (MulVCM writes it)
      - ./${CREDS_DIR}/${c.name}.json:${CONN_MOUNT}:ro
      # nginx's certificate, the same for every connector (MulVCM renews it)
      - ./${CERTS_DIR}:${CERT_MOUNT}:ro
      # your own nginx config; MulVCM never writes in here
      - ./${CONNECTOR_DIR}/${c.name}/nginx:/etc/nginx/conf.d:ro${
        c.type === "openvpn"
          ? `
      # the .ovpn you were handed (conf/connect.ovpn)
      - ./${CONNECTOR_DIR}/${c.name}/${CONF_DIR}:${CONF_MOUNT}:ro`
          : c.type === "wireguard"
            ? `
      # the wg .conf you were handed (conf/connect.conf)
      - ./${CONNECTOR_DIR}/${c.name}/${CONF_DIR}:${CONF_MOUNT}:ro`
            : c.type === "ipsec"
              ? `
      # the swanctl.conf you were handed (conf/swanctl.conf)
      - ./${CONNECTOR_DIR}/${c.name}/${CONF_DIR}:${CONF_MOUNT}:ro`
              : ""
      }${sysctls.length ? `\n    sysctls:\n${sysctls.map((x) => `      - ${x}`).join("\n")}` : ""}
${
      PROXY_TUN
        ? `    # DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION: one network for every
    # connector and MulVCM, which talks to the agent (:${AGENT_PORT}) over it
    networks: [${AGENT_NETWORK}]
    ports:
      - "${c.socksPort}:1080"   # SOCKS5 into this VPN${c.publish ? "" : `
      - "${c.httpPort}:443"     # nginx (https), same netns as the tunnel`}`
        : `    # a network of its own: no other connector can reach this one
    networks: [${isolatedNet(c.name)}]
    ports:${
            c.publish
              ? ""
              : `
      # nginx (https), same netns as the tunnel; this machine only, so no other
      # connector reaches it through a host address
      - "127.0.0.1:${c.httpPort}:443"`
          }`
    }${
      c.publish?.length
        ? `
      # the connection's own list (ports.publish in its .json; nginx listens on 443)${c.publish.map((p) => `
      - "${p}"`).join("")}`
        : ""
    }${
        c.terminalPort
          ? `
      # DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS: shells inside this VPN; this machine only
      - "127.0.0.1:${c.terminalPort}:${TERMINAL_PORT}"`
          : ""
      }
    restart: ${restart}
`;
  // an empty ports.publish (and no terminal) leaves "ports:" with nothing under it: null
  return block.replace(/\n    ports:\n(?! {6})/, "\n    ports: []\n");
}

/**
 * DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS only: web-terminal, the browser side of the node-terminals (it
 * holds no shells itself). MulVCM starts it at its own start and removes it when the
 * switch is off again.
 */
const WEB_TERMINAL_SERVICE = `  # DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS=true on MulVCM: the browser terminal for the
  # node-terminals in every connector. MulVCM starts it; unset the variable to remove it.
  web-terminal:
    image: ${WEB_TERMINAL_IMAGE}
    container_name: ${WEB_TERMINAL_CONTAINER}
    ports:
      # this machine only; https with a certificate it makes on first start
      - "127.0.0.1:${WEB_TERMINAL_PORT}:8080"
    volumes:
      - web-terminal-data:/data
    restart: unless-stopped
`;

/** compose key and network name of a connector's own network */
function isolatedNet(name: string): string {
  return `mulvcm-${name.toLowerCase()}`;
}

/**
 * Not external, so this file comes up on its own (no MulVCM, no network made before).
 * Isolated: one network per connector; isolate=strict makes podman drop traffic between
 * it and every other network (Docker keeps bridge networks apart anyway).
 */
function networksBlock(conns: Conn[]): string {
  if (PROXY_TUN) {
    return `# DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION: the connectors' shared network;
# MulVCM joins it to reach each agent
networks:
  ${AGENT_NETWORK}:
    name: ${AGENT_NETWORK}
`;
  }
  if (!conns.length) return "";
  return `# one network per connector, so no VPN can reach another
networks:
${conns
  .map(
    (c) => `  ${isolatedNet(c.name)}:
    name: ${isolatedNet(c.name)}
    driver_opts:
      isolate: "strict"
`,
  )
  .join("")}`;
}

/**
 * sha256 of every default.conf MulVCM has shipped; a file with one of these was never
 * edited. Add the old hash here whenever NGINX_DEFAULT changes.
 */
const STOCK_DEFAULT_HASHES = new Set([
  // 443, certificate made by the connector's entrypoint
  "7ee49ea7314e2f5dd3081fd398c0db336a3dcfe6ee31bb6fc66fee5c573b28dc",
  // shared certs/ certificate, before the per-domain example
  "87ee281615a2936f31734493e7a8ff3adec53d01ba5e0ec6c50b71a953e8e51f",
  // per-domain example under /etc/letsencrypt/live
  "82f38999133df736a5d5b332d83225433b5251a0bf6c9dbdcf1ecea197e245ab",
  // per-domain example with ssl_certificate lines under /tmp/mulvcm-certs
  "cd64559b0ec9861cad82acc95d088c66af67becf48716ba943ed13759c75c96a",
]);

function isStockDefault(content: Buffer): boolean {
  const h = createHash("sha256").update(content).digest("hex");
  return h === createHash("sha256").update(NGINX_DEFAULT).digest("hex") || STOCK_DEFAULT_HASHES.has(h);
}

/** Lowest free host port at or above the base, counting what the other connections took. */
function freePort(taken: number[], base: number): number {
  const used = new Set(taken.filter(Boolean));
  let p = base;
  while (used.has(p)) p++;
  return p;
}

/**
 * Rewrite docker-compose.yml from the connections that exist right now, so a deleted
 * .json drops its service and an edited one updates in place.
 */
export async function regenerateCompose(): Promise<string> {
  // the services mount conf/ and creds/<name>.json, so older layouts move first
  await migrateEnvCreds();
  await migrateAllLegacyConf();
  const conns = connections();
  // a connection written before ports were tracked still gets a stable slot here
  for (const [field, base] of [
    ...(PROXY_TUN ? [["socksPort", SOCKS_PORT_BASE]] : []),
    ["httpPort", HTTP_PORT_BASE],
  ] as [keyof Pick<Conn, "socksPort" | "httpPort">, number][]) {
    // own port lists hold host ports too
    const used = new Set([...conns.map((c) => c[field]), ...heldByOthers()].filter(Boolean));
    let next = base;
    for (const c of conns) {
      if (c[field] || (field === "httpPort" && c.publish)) continue;
      while (used.has(next)) next++;
      c[field] = next;
      used.add(next);
    }
  }
  const body =
    (conns.length ? conns.map(serviceBlock).join("\n") : "  # no connections yet — create one in MulVCM → VPNs\n") +
    (TERMINALS ? `\n${WEB_TERMINAL_SERVICE}` : "");
  await writeText(
    COMPOSE_FILE,
    `# Generated by MulVCM from creds/*.json — one service per connection in the VPNs tab.
# Saving a connection rewrites this file, so change the connection (or its .json)
# rather than editing here.
#
#   docker compose up -d            (every connector is rebuilt; the cache makes it quick)
#   docker compose up -d <name>
name: ${COMPOSE_PROJECT}

services:
${body}
${networksBlock(conns)}${TERMINALS ? "\nvolumes:\n  web-terminal-data:\n" : ""}`,
  );
  return COMPOSE_FILE;
}

// --------------------------------------------------------------- create / update

/**
 * Rewrite a connector folder from scratch. Everything MulVCM generates is replaced,
 * and anything else that was dropped in there is removed — the folder is output, not
 * a place to keep things. The exceptions are KEEP_DIRS: nginx/ and conf/ hold
 * configuration no generator could guess and are mounted into the container as they are.
 */
async function writeTemplates(name: string, container: string, type: VpnType): Promise<string[]> {
  const dir = `${CONNECTOR_DIR}/${name}`;
  const abs = resolveSafe(dir);
  await migrateLegacyConf(name);
  for (const entry of await fs.readdir(abs).catch(() => [] as string[])) {
    if (KEEP_DIRS.includes(entry)) continue;
    await fs.rm(`${abs}/${entry}`, { recursive: true, force: true });
  }
  await writeText(`${dir}/Docker/Dockerfile`, dockerfile(name, container, type));
  await writeText(`${dir}/Docker/entrypoint.sh`, entrypoint(name));
  await fs.chmod(`${abs}/Docker/entrypoint.sh`, 0o755);
  // the mounts need the folders to exist, and podman will not create them; only the
  // ones this type mounts, so a wireguard connector has no openvpn folder and so on
  // nginx/ is yours. default.conf is written into a new nginx/, and rewritten only
  // while it is still byte for byte a default MulVCM wrote (so it follows the
  // template); edited or deleted, it is left alone for good
  const fresh = !(await fs.stat(`${abs}/nginx`).catch(() => null));
  await mkdirOwned(`${abs}/nginx`);
  const current = await fs.readFile(`${abs}/nginx/default.conf`).catch(() => null);
  if (fresh || (current && isStockDefault(current))) {
    if (!current || !current.equals(Buffer.from(NGINX_DEFAULT))) await writeText(`${dir}/nginx/default.conf`, NGINX_DEFAULT);
  }
  // nginx's certificate is shared: make it now if certs/ lost it since MulVCM started
  if (!(await fs.stat(resolveSafe(`${CERTS_DIR}/${CERT_FILE}`)).catch(() => null))) await renewCert();
  if (type !== "openconnect") await mkdirOwned(`${abs}/${CONF_DIR}`);
  return [`${dir}/Docker/Dockerfile`, `${dir}/Docker/entrypoint.sh`];
}

/**
 * Before conf/, a connector kept its config in openvpn/ (any *.ovpn or *.conf) or
 * wireguard/ (*.conf). Move every file there into conf/ — the config itself as
 * connect.ovpn / connect.conf — and drop the folder once it is empty. Nothing is
 * overwritten: a name already taken in conf/ leaves that file where it is.
 */
const LEGACY_CONF: [dir: string, config: RegExp, target: string][] = [
  ["openvpn", /\.(ovpn|conf)$/i, "connect.ovpn"],
  ["wireguard", /\.conf$/i, "connect.conf"],
];

export async function migrateLegacyConf(name: string): Promise<void> {
  const base = resolveSafe(`${CONNECTOR_DIR}/${name}`);
  for (const [dir, config, target] of LEGACY_CONF) {
    const old = `${base}/${dir}`;
    const entries = await fs.readdir(old).catch(() => null);
    if (!entries) continue;
    const main = entries.find((f) => config.test(f));
    for (const f of entries) {
      const dest = `${base}/${CONF_DIR}/${f === main ? target : f}`;
      if (await fs.stat(dest).catch(() => null)) continue;
      await mkdirOwned(`${base}/${CONF_DIR}`);
      await fs.rename(`${old}/${f}`, dest);
    }
    await fs.rmdir(old).catch(() => {}); // only goes when empty
  }
}

/** Every connector folder, moved off openvpn/ and wireguard/ — run once at start. */
export async function migrateAllLegacyConf(): Promise<void> {
  const entries = await fs.readdir(resolveSafe(CONNECTOR_DIR)).catch(() => [] as string[]);
  for (const name of entries) await migrateLegacyConf(name).catch(() => {});
}

/** Lines only an OpenVPN config has, used to tell a config from base64 of one. */
function looksLikeConfig(text: string): boolean {
  return /^\s*(client|remote\s|dev\s|proto\s|tls-client|<ca>|auth-user-pass)/m.test(text);
}

/**
 * The config text as it should be written: either the config itself or base64 of it
 * (OpnSOCKS' CONFIG_BASE64), so whichever one you were handed can be pasted straight
 * in. Throws on anything that is neither, which is checked before any file is written.
 */
export function normalizeOvpnConfig(text: string): string {
  const body = text.replace(/\r\n/g, "\n").trim();
  if (looksLikeConfig(body)) return body;
  const packed = body.replace(/\s+/g, "");
  const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(packed) ? Buffer.from(packed, "base64").toString("utf8") : "";
  if (!looksLikeConfig(decoded)) {
    throw new HttpError(400, "that is neither an OpenVPN config nor base64 of one (no client/remote/dev line)");
  }
  return decoded.replace(/\r\n/g, "\n").trim();
}

/**
 * Save a config into the .ovpn the connector already uses, else conf/connect.ovpn;
 * mode 600, kept on save.
 */
export async function writeOvpnConfig(name: string, text: string): Promise<string> {
  const rel = configFileOf(name, "openvpn") || `${CONNECTOR_DIR}/${name}/${CONF_DIR}/connect.ovpn`;
  await writeText(rel, `${normalizeOvpnConfig(text)}\n`);
  return rel;
}

/**
 * The config a connector of this type actually uses: the first *.ovpn (openvpn) or
 * *.conf (wireguard) in conf/, or conf/swanctl.conf (ipsec) — the same file the agent picks. "" when there is none.
 */
export function configFileOf(name: string, type: VpnType): string {
  if (type === "openconnect") return "";
  // ipsec reads swanctl.conf only and wireguard skips it (both are *.conf), the same
  // rule as the agent, so a type switch never picks up the other type's file
  const pick =
    type === "openvpn"
      ? (e: string) => /\.ovpn$/i.test(e)
      : type === "ipsec"
        ? (e: string) => e.toLowerCase() === "swanctl.conf"
        : (e: string) => /\.conf$/i.test(e) && e.toLowerCase() !== "swanctl.conf";
  try {
    const f = fsSync.readdirSync(resolveSafe(`${CONNECTOR_DIR}/${name}/${CONF_DIR}`)).sort().find(pick);
    return f ? `${CONNECTOR_DIR}/${name}/${CONF_DIR}/${f}` : "";
  } catch {
    return "";
  }
}

/** true when a connector already has a .ovpn in its conf/ folder. */
export function hasOvpnConfig(name: string): boolean {
  try {
    return fsSync.readdirSync(resolveSafe(`${CONNECTOR_DIR}/${name}/${CONF_DIR}`)).some((f) => /\.ovpn$/i.test(f));
  } catch {
    return false;
  }
}

/**
 * A TOTP seed as quick-gotp wants it: base32, upper case, no spaces or padding. Takes the
 * seed itself or the otpauth:// link a QR code holds. Throws before anything is written.
 */
export function normalizeOtpSecret(text: string): string {
  let v = text.trim();
  if (/^otpauth:\/\//i.test(v)) {
    try {
      v = new URL(v).searchParams.get("secret") ?? "";
    } catch {
      v = "";
    }
  }
  v = v.replace(/[\s-]+/g, "").replace(/=+$/, "").toUpperCase();
  if (v.length < 16 || !/^[A-Z2-7]+$/.test(v)) {
    throw new HttpError(400, "OTP secret must be a base32 TOTP seed (A-Z, 2-7, at least 16 chars) or an otpauth:// link");
  }
  return v;
}

/** A wg-quick config has an [Interface] with a PrivateKey and at least one [Peer]. */
function looksLikeWgConfig(text: string): boolean {
  return /^\s*\[Interface\]/im.test(text) && /^\s*PrivateKey\s*=/im.test(text) && /^\s*\[Peer\]/im.test(text);
}

/**
 * The wg .conf as it should be written: the config itself or base64 of it, like the
 * .ovpn. Throws on anything else, checked before any file is written.
 */
export function normalizeWgConfig(text: string): string {
  const body = text.replace(/\r\n/g, "\n").trim();
  if (looksLikeWgConfig(body)) return body;
  const packed = body.replace(/\s+/g, "");
  const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(packed) ? Buffer.from(packed, "base64").toString("utf8") : "";
  if (!looksLikeWgConfig(decoded)) {
    throw new HttpError(400, "that is neither a WireGuard config nor base64 of one (needs [Interface] with PrivateKey and a [Peer])");
  }
  return decoded.replace(/\r\n/g, "\n").trim();
}

/**
 * Save a config into the .conf the connector already uses, else conf/connect.conf;
 * mode 600, kept on save.
 */
export async function writeWgConfig(name: string, text: string): Promise<string> {
  const rel = configFileOf(name, "wireguard") || `${CONNECTOR_DIR}/${name}/${CONF_DIR}/connect.conf`;
  await writeText(rel, `${normalizeWgConfig(text)}\n`);
  return rel;
}

/** true when a connector already has a wireguard .conf in its conf/ folder. */
export function hasWgConfig(name: string): boolean {
  return configFileOf(name, "wireguard") !== "";
}

/** A swanctl.conf declares connections { … children { … } … }. */
function looksLikeSwanctl(text: string): boolean {
  return /(^|\s)connections\s*\{/.test(text) && /(^|\s)children\s*\{/.test(text);
}

/** The swanctl.conf as it should be written: the file itself or base64 of it. */
export function normalizeIpsecConfig(text: string): string {
  const body = text.replace(/\r\n/g, "\n").trim();
  if (looksLikeSwanctl(body)) return body;
  const packed = body.replace(/\s+/g, "");
  const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(packed) ? Buffer.from(packed, "base64").toString("utf8") : "";
  if (!looksLikeSwanctl(decoded)) {
    throw new HttpError(400, "that is neither a swanctl.conf nor base64 of one (needs connections { <name> { … children { <name> { … } } } })");
  }
  return decoded.replace(/\r\n/g, "\n").trim();
}

/** Into the .conf the connector already uses, else conf/swanctl.conf; mode 600 (it holds the PSK). */
export async function writeIpsecConfig(name: string, text: string): Promise<string> {
  const rel = `${CONNECTOR_DIR}/${name}/${CONF_DIR}/swanctl.conf`;
  await writeText(rel, `${normalizeIpsecConfig(text)}\n`);
  return rel;
}

/** VPN type from a form; anything unknown is openconnect. */
function vpnType(v: string | undefined): VpnType {
  return v === "openvpn" || v === "wireguard" || v === "ipsec" ? v : "openconnect";
}

/** Checks that need no disk: a bad config or secret stops a save before any write. */
function validate(type: VpnType, input: ConnectorInput): string {
  if (type === "openvpn" && input.ovpnConfig?.trim()) normalizeOvpnConfig(input.ovpnConfig);
  if (type === "wireguard" && input.wgConfig?.trim()) normalizeWgConfig(input.wgConfig);
  if (type === "ipsec" && input.ipsecConfig?.trim()) normalizeIpsecConfig(input.ipsecConfig);
  // a secret only counts while OTP is on
  return input.hasOtp !== false && input.otpSecret?.trim() ? normalizeOtpSecret(input.otpSecret) : "";
}

/** Save a config handed in through the form, into the file the connector uses. */
async function writeConfig(name: string, type: VpnType, input: ConnectorInput): Promise<string[]> {
  if (type === "openvpn" && input.ovpnConfig?.trim()) return [await writeOvpnConfig(name, input.ovpnConfig)];
  if (type === "wireguard" && input.wgConfig?.trim()) return [await writeWgConfig(name, input.wgConfig)];
  if (type === "ipsec" && input.ipsecConfig?.trim()) return [await writeIpsecConfig(name, input.ipsecConfig)];
  return [];
}

export async function createConnector(store: ProfileStore, input: ConnectorInput): Promise<ConnectorResult> {
  const label = String(input.name ?? "").trim();
  if (!NAME_RE.test(label)) {
    throw new HttpError(400, "name must be 2-40 chars of A-Z, a-z, 0-9, . - or _ and start/end alphanumeric");
  }
  // everything on disk and in docker uses the lowercase form; the typed one is kept
  const name = slugify(label);
  const type = vpnType(input.type);
  const otpSecret = validate(type, input);
  const container = String(input.container ?? "").trim() || defaultContainer(label);
  const dir = `${CONNECTOR_DIR}/${name}`;
  const connFile = connRel(name);
  const existing = listConns();
  // a file written before the lowercase rule can still be named Corp.json: it owns the
  // same image, so it is the same connection
  const clash = existing.find((c) => c.slug.toLowerCase() === name);
  if (clash) throw new HttpError(409, `${clash.rel} already describes "${name}" — names are case-insensitive`);
  if (await fs.stat(resolveSafe(dir)).catch(() => null)) throw new HttpError(409, `${dir} already exists`);

  const publish = Array.isArray(input.publish) ? await checkPublish(input.publish) : undefined;
  const keepalive = checkKeepalive(input.keepalive);
  const conn: ConnFile = {
    name: label,
    type,
    container,
    ports: {
      ...(PROXY_TUN ? { socks: freePort(existing.map((c) => c.conn.ports.socks ?? 0), SOCKS_PORT_BASE) } : {}),
      // MulVCM's port only without a list of the user's own
      http: publish ? 0 : freePort(heldByOthers(), HTTP_PORT_BASE),
      ...(TERMINALS ? { terminal: freePort(existing.map((c) => c.conn.ports.terminal ?? 0), TERMINAL_PORT_BASE) } : {}),
      ...(publish ? { publish } : {}),
    },
    auth: { user: String(input.user ?? "").trim(), password: String(input.password ?? "") },
    otp: { enabled: input.hasOtp !== false, secret: otpSecret, manual: input.manualOtp !== false },
    openconnect: { server: String(input.server ?? "").trim(), protocol: String(input.protocol ?? "").trim() || "anyconnect" },
    agent: { token: newAgentToken() },
    ...(keepalive ? { keepalive } : {}),
  };
  const files = await writeTemplates(name, container, type);
  const saved = await writeConn(connFile, conn);
  files.push(...(await writeConfig(name, type, input)));
  files.push(connFile, await regenerateCompose());

  // the .json is the source of truth; the profile only points at it
  const linked = store.list().find((p) => p.connFile === connFile);
  // an OTP connection without a secret must never restart on its own: a retry just
  // meets another code prompt with nobody there to answer it
  const autoRestart = !saved.otp.enabled || !!saved.otp.secret;
  const profile = linked ?? store.create({ name: label, type, container, connFile, autoRestart, manualOtp: input.manualOtp !== false });
  if (linked) store.update(linked.id, { autoRestart });

  return { name, label, type, container, dir, connFile, socksPort: saved.ports.socks ?? 0, httpPort: saved.ports.http, publish: saved.ports.publish, files, profileId: profile.id };
}

/**
 * A connection was edited in the VPNs tab: read its .json, apply the form, write it
 * back whole and regenerate everything derived from it.
 */
export async function updateConnector(profile: Profile, input: ConnectorInput): Promise<string[]> {
  const connFile = profile.connFile;
  if (!connFile) return [];
  const name = slugOf(connFile);
  const c = readConnSync(connFile);
  if (!c) throw new HttpError(404, `${connFile} is missing or is not a connection file`);
  const type = typeof input.type === "string" ? vpnType(input.type) : c.type;
  const otpSecret = validate(type, input);

  // the typed name may change case or spelling, but the files are named after the
  // lowercase form: a different slug would be a different connection
  const label = String(input.name ?? "").trim();
  if (label && slugify(label) !== name.toLowerCase()) {
    throw new HttpError(400, `this connection's files are connector/${name} and ${connFile}; renaming is not supported — create a new connection instead`);
  }
  if (label) c.name = label;
  c.type = type;
  if (typeof input.container === "string") c.container = input.container.trim() || defaultContainer(label || c.name);
  const oc = c.openconnect ?? { server: "" };
  if (typeof input.server === "string") oc.server = input.server.trim();
  if (typeof input.protocol === "string") oc.protocol = input.protocol.trim() || "anyconnect";
  c.openconnect = oc;
  const auth = c.auth ?? { user: "", password: "" };
  if (typeof input.user === "string") auth.user = input.user.trim();
  // an empty password in the form means "keep the stored one"; credential input off clears it
  if (input.clearPassword) auth.password = "";
  else if (input.password) auth.password = input.password;
  c.auth = auth;
  if (typeof input.hasOtp === "boolean") c.otp.enabled = input.hasOtp;
  // otp mode off drops the secret; an empty box with OTP on keeps the stored one
  if (!c.otp.enabled) c.otp.secret = "";
  else if (otpSecret) c.otp.secret = otpSecret;
  if (typeof input.manualOtp === "boolean") c.otp.manual = input.manualOtp;
  if (input.keepalive !== undefined) {
    const ka = checkKeepalive(input.keepalive);
    if (ka) c.keepalive = ka;
    else delete c.keepalive;
  }
  // checked first: a taken port rejects the whole edit before anything is written
  if (input.publish === null && c.ports.publish) {
    // back to MulVCM's port: a free one, picked now
    delete c.ports.publish;
    const used = await usedPorts(connFile);
    const slots = heldByOthers(connFile);
    const busy = (port: number) => slots.includes(port) || used.some((u) => clashes({ ip: "127.0.0.1", port, proto: "tcp" }, u));
    if (!c.ports.http || busy(c.ports.http)) {
      let port = HTTP_PORT_BASE;
      while (busy(port)) port++;
      c.ports.http = port;
    }
  } else if (Array.isArray(input.publish)) {
    c.ports.publish = await checkPublish(input.publish, connFile);
    c.ports.http = 0; // the list replaces it
  }
  // connections written before ports were tracked get one now, so compose can publish it
  const others = listConns().filter((x) => x.rel !== connFile);
  if (PROXY_TUN && !c.ports.socks) c.ports.socks = freePort(others.map((x) => x.conn.ports.socks ?? 0), SOCKS_PORT_BASE);
  if (!c.ports.http && !c.ports.publish) c.ports.http = freePort(heldByOthers(connFile), HTTP_PORT_BASE);
  if (TERMINALS && !c.ports.terminal) c.ports.terminal = freePort(others.map((x) => x.conn.ports.terminal ?? 0), TERMINAL_PORT_BASE);

  await writeConn(connFile, c);
  const files = await writeTemplates(name, c.container, type);
  // an empty config box means "keep the one that is there"
  files.push(...(await writeConfig(name, type, input)));
  files.push(connFile, await regenerateCompose());
  return files;
}

/**
 * At start: bring every connection in line with the DANGEROUS_* switches. With
 * node-terminal on, each .json gets a terminal section and port and each Dockerfile the
 * binary; with it off, all of that is taken out again. The next Start rebuilds the
 * container from the new Dockerfile. Returns the connections that changed.
 */
export async function applyModules(): Promise<string[]> {
  const changed: string[] = [];
  for (const { slug, rel, conn } of listConns()) {
    const on = !!conn.terminal && !!conn.ports.terminal;
    const termOk = on === TERMINALS && !(on && conn.terminal?.allowOrigin !== tidy(conn).terminal?.allowOrigin);
    // a file from before isolation has a socks port but no proxyTun: it is reshaped too
    const proxyOk = !!conn.proxyTun === PROXY_TUN && PROXY_TUN === !!conn.ports.socks;
    if (termOk && proxyOk) {
      // templates follow MulVCM's version (and a stock nginx default.conf with them)
      await writeTemplates(slug, conn.container || defaultContainer(slug), conn.type);
      continue;
    }
    if (PROXY_TUN && !conn.ports.socks) {
      const others = listConns().filter((x) => x.rel !== rel);
      conn.ports.socks = freePort(others.map((x) => x.conn.ports.socks ?? 0), SOCKS_PORT_BASE);
    }
    if (TERMINALS && !conn.ports.terminal) {
      const others = listConns().filter((x) => x.rel !== rel);
      conn.ports.terminal = freePort(others.map((x) => x.conn.ports.terminal ?? 0), TERMINAL_PORT_BASE);
    }
    await writeConn(rel, conn);
    await writeTemplates(slug, conn.container || defaultContainer(slug), conn.type);
    changed.push(slug);
  }
  // always: the web-terminal service and the networks follow the switches too
  await regenerateCompose();
  return changed;
}

/**
 * A connection was deleted in the VPNs tab: take its files with it and drop its
 * service from the compose file. The container itself is left alone — remove it with
 * `docker rm -f <container>` if it is still running.
 */
export async function removeConnector(profile: Profile): Promise<string[]> {
  const connFile = profile.connFile;
  if (!connFile) return [];
  const name = slugOf(connFile);
  if (!NAME_RE.test(name)) throw new HttpError(400, `refusing to delete files for "${name}"`);
  const removed: string[] = [];
  for (const rel of [connFile, `${CONNECTOR_DIR}/${name}`]) {
    if (!(await fs.stat(resolveSafe(rel)).catch(() => null))) continue;
    await removeFile(rel);
    removed.push(rel);
  }
  removed.push(await regenerateCompose());
  return removed;
}
