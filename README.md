# MulVCM — Multi VPN Connection Manager

One web page (port 8080) for running many VPN connections side by side and using them:

- **connectors**: one container per VPN, built from `connector/<name>/` (a Debian
  `Dockerfile` + its `entrypoint.sh`) and described by `creds/<name>.json`, with a
  `docker-compose.yml` generated from them. In every container
  [mulvcm-agent](agent/) keeps nginx running next to the VPN client and drives the
  client for MulVCM. Every connector is **isolated**: a network of its own, no proxy,
  nothing one VPN could use to reach another (see [Isolation](#isolation)). Three kinds of
  connection: **openconnect** (Cisco AnyConnect, GlobalProtect, Juniper, …), **openvpn**,
  which takes a `.ovpn` file — the shape of
  [OpnSOCKS](https://github.com/onixldlc/OpnSOCKS), with nginx added — and
  **wireguard**, which takes a wg-quick `.conf` and needs no login at all, and
  **ipsec** (strongSwan), which takes a `swanctl.conf` — IKEv1/IKEv2 gateways such as
  FortiGate dial-up IPsec, which openconnect cannot speak.
- **nginx sidecars**: a reverse proxy *inside* each VPN's network, so nginx reaches Kibana &
  co. directly (nginx can't proxy through SOCKS). Config edited, `nginx -t`-checked and
  hot-reloaded from the **Proxies** tab.
- **one-click login**: **Start** in the **VPNs** tab builds and starts the container and
  asks its agent to connect; what the VPN needs shows up as a card:
  - unknown cert → pinned on first contact; pinned cert changed → re-pin in one click
  - one-time code → typed into the OTP card, or generated from a stored TOTP secret
  - everything the agent and the client print streams into the session log
- **generated files**: **VPNs → + New** (or editing a connection) writes
  `connector/<name>/`, `creds/<name>.json` and the connection's service in
  `docker-compose.yml`, on a free host port. With OTP off (or OTP on with a secret) the
  container connects by itself when it starts.
- **files**: a collapsible workspace tree and the real VS Code editor
  ([Monaco](https://github.com/microsoft/monaco-editor), bundled into the image, no CDN)
  with syntax highlighting for Dockerfile / YAML / shell / JSON / .env, find & replace,
  multi-cursor and ctrl+S to save.

TypeScript, Node 22, no runtime dependencies (stdlib `http` + server-sent events); Monaco
is a build-time dependency, served from the image as static files. The connector agent is
Go, standard library only.

## Deploy

All you need is [`docker/docker-compose.yml`](docker/docker-compose.yml):

```sh
mkdir mulvcm && cd mulvcm
# put docker/docker-compose.yml here as ./docker-compose.yml
docker compose up -d
docker logs mulvcm            # prints http://localhost:8080/?t=<token>
```

First start creates, next to that file:

```
docker-compose.yml               ← runs MulVCM (the file you downloaded)
data/                            ← login token, saved connections
services/                        ← everything MulVCM writes for you
  connector/<name>/              ← Dockerfile + entrypoint.sh per connection
  connector/<name>/nginx/        ← your nginx config    (default.conf kept current only while unedited)
  connector/<name>/conf/         ← connect.ovpn (openvpn), connect.conf (wireguard) or
                                   swanctl.conf (ipsec),
                                   never regenerated
  creds/<name>.json              ← the connection: settings + credentials (mode 600)
  certs/                         ← nginx's self-signed certificate, one for all connectors
```

Files MulVCM writes take the owner of the `services/` folder, so you can edit them from
the host too.

Podman: `./services` and `./data` must exist before `up` — podman does not create
bind-mount sources (this repo tracks them empty under `docker/`). Then set
`DOCKER_SOCK=/run/user/$(id -u)/podman/podman.sock` (rootless) or `/run/podman/podman.sock`.
SELinux hosts may need `:z` on the mounts.

> The image `ghcr.io/onixldlc/mulvcm` has to be published first (no CI workflow yet).
> Until then build locally from the repo root:
> `docker compose -f docker/docker-compose.yml -f docker/compose.dev.yml up -d --build`
> Rootless podman: add `-f docker/compose.podman.yml`, which mounts
> `$XDG_RUNTIME_DIR/podman/podman.sock` so no `DOCKER_SOCK` is needed.
> No engine at all (UI / scaffolding work only): add `-f docker/compose.nosock.yml`
> instead, which drops the socket mount.

## Using it

Only **VPNs** and **Files** are live right now; Proxies and Compose are parked while the
connector flow is being rebuilt.

1. **VPNs → + New**: Name, **VPN type** (openconnect, openvpn, wireguard or ipsec), Server and
   Protocol (openconnect only), the **OpenVPN config** (openvpn only — the `.ovpn` or
   base64 of it), the **WireGuard config** (wireguard only — the `.conf` or base64 of
   it), the **IPsec config** (ipsec only — the `swanctl.conf` or base64 of it), Container name (empty = `VPN-<name>`), **Credential** (username + password) and
   **OTP** (a one-time code, optionally generated from a secret; for openvpn also
   **manual OTP**).
   The name is shown the way you type it (`Corp-VPN`), while `<name>` below is its
   lowercase form (`corp-vpn`): a docker image reference cannot hold a capital, so the
   folder, the `.json`, the compose service and the image all use it. Two names that
   differ only in case are therefore the same connection and the second one is refused.
   The typed name lives in the `.json`'s `name`, so it survives a restart; renaming a
   connection is not supported — the files are named after it — but changing its case is.
2. Saving writes the connection's files — nothing is built or started:

   ```
   connector/<name>/Docker/Dockerfile     Debian + the VPN client + nginx
   connector/<name>/Docker/entrypoint.sh  the container's command: execs the agent
   creds/<name>.json                    the connection, mode 600
   docker-compose.yml                   regenerated: one service per connection
   ```

3. **Start** in the VPNs tab: `compose up -d --build <name>`, then the agent connects
   and MulVCM shows its certificate / OTP cards. **Edit** opens the same dialog on the
   saved values, the `.ovpn` / `.conf` loaded into its box.

## Workspace layout

```
connector/<name>/Docker/  Dockerfile, entrypoint.sh — regenerated on every save
connector/<name>/nginx/   your own nginx config, mounted on conf.d; default.conf updated only while unedited
connector/<name>/conf/    connect.ovpn / connect.conf: never generated, mounted read-only
creds/<name>.json         the connection — the source of truth MulVCM reads and writes
certs/                    mulvcm.crt + mulvcm.key: nginx's certificate for every connector
docker-compose.yml        generated from every creds/*.json, one service each
```

A save (and every MulVCM start) rewrites `Docker/` and `docker-compose.yml`, so hand
edits to those are replaced. `conf/` is never touched. `nginx/` is yours, with one
exception: `default.conf` — nginx's default server (welcome page on `:443`, which the
compose service publishes as the connection's HTTP port) plus a commented reverse-proxy
example — is written into a new `nginx/`, and **rewritten only while it is still byte for
byte a default MulVCM shipped** (its sha256 is checked against every version), so an
untouched one follows the template. Change one byte, or delete it, and MulVCM never
touches it again; delete the whole `nginx/` folder to get the default back. Add your own
`*.conf` next to it freely. Debian's own `sites-enabled/default` is removed from the
image.

**Per-site certificates.** The agent reads every `server_name` of a TLS server block
(`listen … ssl`, or `ssl on;`) in `nginx/*.conf`; plain-http servers get none. It
makes a self-signed certificate for each (in the container only, under
`/tmp/mulvcm-certs/<domain>/`), and nginx picks it by the name the browser asked for. A
site needs no certificate lines:

```nginx
server {
    listen 443 ssl;
    server_name proxmox.vcm.example.com;
    location / { proxy_pass https://10.0.0.2:8006; proxy_ssl_verify off; }
}
```

How: the agent writes `/etc/nginx/sites-enabled/mulvcm-certs.conf` (Debian's nginx loads
it next to `conf.d/`), an http-level `map $ssl_server_name` with `ssl_certificate
$mulvcm_cert;`. `ssl_certificate` lines in a server block still win, as in
`default.conf`. Names no certificate covers get a `_default` one (`localhost`).

Every certificate covers its name **and every subdomain of it**, whether the config says
`example.com`, `*.example.com` or nginx's `.example.com` (the domain plus every
subdomain, the form to use when nginx should route the subdomains there too). `_`, regex
(`~…`) and `www.example.*` names get none.

**Saving is enough.** The agent checks `nginx/*.conf` every 2 s; when one is added,
removed or saved it makes the missing certificates, runs `nginx -t` and reloads. A
config that fails the test is logged and left out until the next save. All certificates
are made fresh on every container start. Self-signed, so the browser warns once per
site.

**The shared certificate** in `certs/` is for anything not tied to one name, like
`default.conf`'s catch-all server. It is **one self-signed pair for every connector**:
`certs/mulvcm.{crt,key}` in the workspace, mounted read-only on each connector's
`/etc/nginx/ssl`. MulVCM **makes it fresh on every start of MulVCM**, and again
whenever it writes a connector while `certs/mulvcm.crt` is missing (one year, CN
`mulvcm`, SANs `localhost`, `mulvcm`, `127.0.0.1` plus `CERT_HOSTS`), so the browser has one certificate
to trust, again after each MulVCM restart. A connector serves the new one from its next
(re)start. For a certificate of your own, keep it outside `certs/` (that folder is
overwritten), e.g. in `nginx/`, and point the `ssl_certificate` lines at it — editing
`default.conf` that way makes it yours, so MulVCM stops updating it.

Editing or deleting a `creds/*.json` from
the **Files** tab regenerates the compose file too.

Any `creds/*.json` with a `type` is a connection: drop one in there by hand and it shows
up. **Delete** in the VPNs tab removes the whole connection: `creds/<name>.json`,
`connector/<name>/` and its compose service. The container itself is left running —
`docker rm -f <container>` if you want it gone too.

### The connection file

`creds/<name>.json` holds only what its type uses — a WireGuard connection carries no
openconnect or openvpn settings, and switching the type drops the old section:

```json
{
  "name": "Corp-VPN",
  "type": "openconnect",
  "container": "VPN-Corp-VPN",
  "ports": { "publish": ["127.0.0.1:18081:443", "127.0.0.1:17022:7022"] },
  "auth": { "user": "alice", "password": "…" },
  "otp": { "enabled": true, "secret": "JBSWY3DPEHPK3PXP" },
  "openconnect": {
    "server": "vpn.corp.example", "protocol": "anyconnect",
    "authgroup": "", "servercert": "pin-sha256:…", "extraArgs": ""
  },
  "verbose": false,
  "agent": { "token": "…" }
}
```

| key | |
|---|---|
| `auth` | only with credential input on |
| `otp.secret` | only with OTP on; TOTP seed (base32) the agent makes codes from |
| `otp.manual` | openvpn only: the code goes next to the password (`pw123456`) |
| `openvpn` | `{ "config": "", "extraArgs": "" }` — empty config = first `*.ovpn` in `conf/` |
| `wireguard` | `{ "config": "" }` — empty config = first `*.conf` in `conf/` other than `swanctl.conf` |
| `ipsec` | `{ "config": "" }` — empty config = `conf/swanctl.conf` |
| `verbose` | client debug output (`-v`) in the session log |
| `agent.token` | bearer token for the agent's API; generated, keep it secret |
| `ports.publish` | every host port the container publishes, as compose lines (below) — nginx (`:443`), node-terminal (`:7022`), microsocks (`:1080`) and your own; there are no other port keys |
| `keepalive` | `{ "method": "ping"\|"curl", "target": "…", "every": 30, "fails": 3 }` — see [Keep alive](#keep-alive) |

It is re-read at every Start and sent to the agent with every connect, so changing it
needs no restart of MulVCM or of the container. **Trust & pin** writes
`openconnect.servercert` back.

**Ports.** The connection dialog's **Ports** is a list of compose lines, one per row
(`[ip:]host:container[/tcp|udp]`, e.g. `0.0.0.0:8443:443` or `127.0.0.1:2222:22`; nginx
listens on `443`), saved as `ports.publish`. A new connection starts with one line,
`127.0.0.1:<first free from 18080>:443`, so a different port is just an edit of that
number. Switched-on modules add their own line when it is missing:
`127.0.0.1:<free from 17022>:7022` for node-terminal, `0.0.0.0:<free from 12080>:1080` for
microsocks; switching the module off removes it. Files from before the list (with
`ports.http` / `ports.socks` / `ports.terminal` numbers) are rewritten as lines at start. The list scrolls, pasting several lines fills
several rows, and an empty list publishes nothing. Only the host side can clash: each row
shows on its right whether its host port is free; when it is not, a line under it says
who holds it and offers the five ports either side (free ones clickable). Saving checks
again, against every other connection, the web-terminal and whatever `docker ps` shows
running (when MulVCM has the engine), and refuses a taken port with its holder's name.
`0.0.0.0` overlaps every address.

**Migration:** connections made before this kept their settings in `creds/<name>.env`
(`OC_*` keys). At start MulVCM converts every such file that has no `.json` next to it and
deletes the `.env`. Old profiles linked to the `.env` follow it to the `.json`.

## mulvcm-agent

The program every connector container runs ([`agent/`](agent/), Go, standard library
only), started by `Docker/entrypoint.sh` under tini, so orphans are reaped. It is
built in a stage of MulVCM's own Dockerfile (from `agent/`, no clone), and every
connector Dockerfile takes the binary from that image —
`FROM $MULVCM_IMAGE AS agent` + `COPY --from=agent` — the way it takes quick-gotp from
its build stage. Rebuilding MulVCM, then a connector, updates it. It does:

- **nginx** after `nginx -t` passes, restarted with backoff (1 s → 30 s) if it dies — a broken config is
  reported once and retried, it never takes the container down;
- **the VPN client** of the connection's type, through one driver each (below);
- **autostart**: with OTP off, or OTP on with a secret, the tunnel comes up when the
  container starts; otherwise it waits for a code;
- **microsocks** on `:1080`, only with `DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION` (same backoff);
- **keep alive**: pings or curls one target through the tunnel, so the VPN never idles
  out ([below](#keep-alive));
- **SIGTERM** (`docker stop`) takes the tunnel down cleanly before exiting.

States: `down`, `connecting`, `needs_otp`, `up`, `cert_mismatch`, `failed`. A tunnel that
goes away by itself while `up` (the client exits, or keep alive gets no answer) is
**lost**: the agent reports `failed` and **exits, which stops the container**. It does not
retry on its own; the compose restart policy decides:

| connection | `restart:` | after a lost tunnel |
|---|---|---|
| OTP off, or OTP with a secret | `unless-stopped` | the container starts again and the agent connects by itself |
| OTP with a typed code | `"no"` | stays stopped until someone starts it with a new code |

A `down` you ask for (`ctl down`, Stop, a new code with `ctl otp`) is never a loss.

### Keep alive

Set in the connection dialog (**Keep alive**: off / ping / curl + a target), or as
`keepalive` in `creds/<name>.json`. Every `every` seconds (10–300, default 30) while the
tunnel is up, the agent sends one probe to a host **inside the VPN**; `fails` misses in a
row (1–10, default 3) mean the tunnel is lost (above). The traffic itself keeps servers
that drop idle sessions from dropping this one.

There is no command to configure, only a target. The agent builds the whole command line
itself and runs it without a shell:

| method | target | runs |
|---|---|---|
| `ping` | a host name or IP: `10.0.0.1`, `gw.corp.example` | `ping -n -c 1 -W 6 <target>` |
| `curl` | `http(s)://host[:port][/path]` only, no `user:pw@`, `?query` or `#fragment` | `curl -q -sS -o /dev/null -k --max-time 8 --max-redirs 0 --proto =http,https --noproxy * <url>` |

A target with anything else (a leading `-`, spaces, `;`, `$(…)`, another scheme) is refused
when the connection is saved (MulVCM checks it) and again by the agent, which then leaves
keep alive off and logs why. For curl any HTTP answer counts, error pages included: the
question is "does the tunnel carry traffic", not "is the site healthy" (hence `-k` too).
The agent reads `keepalive` from the mounted file on every probe, so changing it needs
no reconnect.

### API

On `127.0.0.1:7070` inside the container — nothing outside it can reach it, MulVCM comes
in with `docker exec … mulvcm-agent ctl` (below). Only with `DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION` it
listens on `:7070` of the shared `mulvcm` network. Never published to the host. Every
request with `Authorization: Bearer <agent.token>`:

| route | |
|---|---|
| `GET /status` | state, interface / address, since, last error, pins, socks + nginx running |
| `GET /events?after=<seq>` | long-poll (25 s): returns as soon as the state moves past `seq` |
| `POST /up` `{config?}` | connect; answers when it is up, needs a code, or failed |
| `POST /otp` `{code, config?}` | take the tunnel down, connect again with this code |
| `POST /down` | disconnect (also cancels a connect in progress) |
| `GET /logs?from=N&follow=1` | the agent's and its children's output; `from=-1` = from now |
| `POST /nginx/reload` | `nginx -t`, then reload |

`config` is the connection file: MulVCM sends its current copy with every connect, so the
agent never acts on a stale mount.

Inside the container the same thing without curl or a token:

```sh
docker exec <container> mulvcm-agent ctl status
docker exec <container> mulvcm-agent ctl otp 123456
docker exec <container> mulvcm-agent ctl down
docker exec <container> mulvcm-agent ctl up
docker exec <container> mulvcm-agent ctl logs -f
docker exec <container> mulvcm-agent ctl reload
```

### How MulVCM reaches it

Isolated (the default): every request is `docker exec <container> mulvcm-agent ctl
<METHOD> <path>`, logs included. MulVCM joins no connector network.

> **Rule: never reach a connector over a network in isolated mode.** Joining one
> connector's network to talk to its agent means joining all of them, and then MulVCM
> is a bridge between every VPN. Requests go through the engine instead, into the
> container, to `127.0.0.1:7070`. `mulvcm-agent ctl` does this, and every connector
> image also has `curl` for the same thing by hand:
>
> ```sh
> docker exec VPN-corp curl -s -H "Authorization: Bearer <agent.token>" http://127.0.0.1:7070/status
> ```

With `DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION`: connectors share the network `mulvcm`; MulVCM creates it
when missing (labelled as the compose project's, so compose reuses it), connects its own
container to it and calls `http://<container>:7070`, falling back to `docker exec` when
that does not work (MulVCM not in a container, a remote engine).

Either way the generated `docker-compose.yml` declares its networks itself (none is
external), so `docker compose up` in `services/` works on a host with no MulVCM at all:
compose creates them, the agents connect on their own (OTP off, or OTP with a secret).
Only a connection that waits for a typed code needs MulVCM.

Connectors keep running when MulVCM stops. When MulVCM starts again it asks every agent
for its state, so a tunnel that stayed up shows as connected.

### Changing a running connector without reconnecting

Recreating a connector container (`docker compose up` after a compose change, a rebuild)
drops its tunnel, and with a typed one-time code that means a new code. Most changes do
not need that. Everything below works from the host with `docker exec` / `podman exec`
alone, so it also works where MulVCM must not hold the engine socket (critical hosts: run
MulVCM with `-f docker/compose.nosock.yml` for editing, and run these yourself).

| change | how it takes effect | tunnel |
|---|---|---|
| `connector/<name>/nginx/*.conf` (sites, proxies, `server_name`) | save the file: the agent sees it within 2 s, makes certificates for new TLS `server_name`s, runs `nginx -t` and reloads. By hand: `ctl reload` | stays up |
| a broken nginx config | `nginx -t` fails, the running nginx keeps the old config; fix and save again | stays up |
| `keepalive` in `creds/<name>.json` | read on the next probe | stays up |
| other `creds/<name>.json` settings (server, user, OTP, …) | used by the next connect: `ctl up`, or `ctl otp <code>` | reconnects |
| `connector/<name>/conf/` (`.ovpn`, wg `.conf`) | used by the next connect | reconnects |
| `ports`, the Dockerfile, a new MulVCM / agent version | needs the container recreated (`docker compose up -d <name>`) | **dropped** — plan these before connecting |

Both folders are bind-mounted read-only into the container (`nginx/` on
`/etc/nginx/conf.d`, the `.json` on `/etc/mulvcm/connection.json`), so the edit can come
from MulVCM's Files tab, your editor on the host, or `git pull`; nothing has to be copied
in. MulVCM writes the `.json` in place, so the single-file mount keeps seeing it.

From the host, by container name (`VPN-<name>` unless set):

```sh
# what is it doing
docker exec VPN-corp mulvcm-agent ctl status
docker exec VPN-corp mulvcm-agent ctl logs -f

# nginx: test + reload now (instead of waiting for the file watcher)
docker exec VPN-corp mulvcm-agent ctl reload
docker exec VPN-corp nginx -t                 # just test, change nothing

# the tunnel
docker exec VPN-corp mulvcm-agent ctl up       # connect (cookie / OTP secret, or asks)
docker exec VPN-corp mulvcm-agent ctl otp 123456
docker exec VPN-corp mulvcm-agent ctl down

# any API route; the token is read from the mounted .json, never typed
docker exec VPN-corp mulvcm-agent ctl GET /status
echo '{"code":"123456"}' | docker exec -i VPN-corp mulvcm-agent ctl POST /otp
```

`podman exec` takes the same arguments. `ctl` exits 0 on success and 1 otherwise, so it
fits scripts and cron (`… ctl reload || alert`). None of this joins a network or needs
the socket inside any container: the engine runs the command in the connector, which
talks to its own agent on `127.0.0.1:7070`.

## Connection types

### openconnect

1. First contact with no pin: `openconnect --authenticate --non-inter` reports the
   server's certificate; the agent pins it (trust on first use — the fingerprint is in
   the session log, check it against what the VPN owner published) and MulVCM writes it
   to `openconnect.servercert`.
2. Login: `openconnect --authenticate --passwd-on-stdin` with the password and the code
   on stdin. It prints a session cookie, kept in the container's `/var/lib/vpn/` and
   never logged.
3. Tunnel: `openconnect --cookie-on-stdin`, up once it prints `Connected as`.

A reconnect tries the kept cookie first, so a tunnel that drops comes back **without a
new code** for as long as the server honours it.

| | openconnect runs |
|---|---|
| first login | 3 — read the certificate, authenticate, open the tunnel |
| later logins | 2 — authenticate, open the tunnel |
| cookie still valid | 1 — open the tunnel |

A pin that **stops** matching is never replaced on its own: the agent reports
`cert_mismatch` with the new fingerprint, the "cert changed" card shows it, and only
**Trust & pin** writes it and connects again. The code used for that attempt is gone with
it, so Trust & pin asks for a fresh one.

### openvpn

The config: paste it into the dialog's **OpenVPN config** box — the `.ovpn` itself or
base64 of it (OpnSOCKS' `CONFIG_BASE64`), whichever you were handed. It is saved to
`connector/<name>/conf/connect.ovpn`, mode 600, and that folder and `nginx/` are the
two a save never touches, so the config survives every regeneration and is mounted into
the container instead of being baked into the image. An empty box on an edit keeps the
config that is there; you can also drop a file in the folder or edit it in the Files tab.
Editing a connection opens the dialog with that config loaded into the box, and Save
writes it back to the same file only when you changed it.

openvpn only reads `*.ovpn` from `conf/`, ipsec only `swanctl.conf`, and wireguard any
other `*.conf`, so switching a connection's type never picks up the other one's file.

Connectors made before `conf/` kept the config in `openvpn/` or `wireguard/`. MulVCM
moves those files into `conf/` at start (the config itself renamed to `connect.ovpn` /
`connect.conf`), never overwriting a file already there, and removes the old folder
once it is empty.
Text that is neither a config nor base64 of one is refused before anything is written.

The agent runs `openvpn` in the config's folder, with an auth file when there is a
username, password or code, and waits up to 45 s for `Initialization Sequence
Completed`; `AUTH_FAILED` fails at once. OTP:

| | code is | retry |
|---|---|---|
| OTP off | never asked; the tunnel comes up at container start | n/a |
| OTP + **manual OTP** | written next to the password (`pw123456`), which is what an OpenVPN server with a token wants | none: openvpn made its one attempt, Start runs the lot again |
| OTP, manual off | written on its own line, for a server that asks a separate challenge | a rejected code is asked again |

The auth file is deleted right after a login that used a code. There is no Server field
(openvpn uses the `remote` in the `.ovpn`) and no certificate pinning (the config carries
its own CA). `openvpn.extraArgs` is appended to the command line.

### wireguard

Paste a wg-quick config (`[Interface]` with `PrivateKey` and `Address`, one or more
`[Peer]`s), or base64 of it. It is saved to `connector/<name>/conf/connect.conf`, mode
600, kept on every regeneration and mounted read-only on `/etc/mulvcm/conf`; text without
`[Interface]`, `PrivateKey` and `[Peer]` is refused before anything is written. An empty
box on an edit keeps it.

The agent copies it to `wg0.conf` and runs `wg-quick up`, then waits up to 10 s for a
first handshake (a warning, not a failure, when none comes); `wg show wg0` tells whether
it is still there. wg-quick itself has no login and no certificate, but the Credential and
OTP sections still work: `wg-quick` runs with `$VPN_USER`, `$VPN_PASSWORD` and, with OTP
on, `$OTP_CODE` (typed, or generated from the secret) in its environment, so
`PreUp`/`PostUp` hooks in the `.conf` can use them.

- Kernel module on the host → kernel WireGuard; none → wg-quick falls back to
  `wireguard-go` (in the image) on the mapped `/dev/net/tun`.
- The compose service sets `net.ipv4.conf.all.src_valid_mark=1`: wg-quick needs it for
  a full tunnel (`AllowedIPs = 0.0.0.0/0`) and cannot set it itself in a container.
- `DNS =` lines go through `openresolv` into the container's `/etc/resolv.conf`.
- IPv6 `Address`/`AllowedIPs` (`::/0`) need IPv6 enabled on the container's network,
  otherwise `wg-quick up` fails; drop the v6 parts from the `.conf` if it is not.
- There is no Server field: the `.conf`'s `Endpoint` is what is dialled.

### ipsec

For IPsec gateways (IKEv1 or IKEv2) — FortiGate dial-up IPsec, strongSwan / libreswan
servers, most firewalls — through **strongSwan**. Paste a `swanctl.conf` (or base64 of
it): `connections { }` with at least one `children { }`, plus `secrets { }` with the
pre-shared key. It is saved to `connector/<name>/conf/swanctl.conf`, **mode 600** (the PSK
is in it), kept on every regeneration and mounted read-only on `/etc/mulvcm/conf`; text
without `connections { … children { … } }` is refused before anything is written.

The agent runs `charon` (the IKE daemon) itself — no `ipsec` starter, no systemd — and
logs it into the session log. It writes a staged file that `include`s yours, loads it
with `swanctl --load-all`, and initiates every `connections.<conn>.children.<child>` it
finds (one already up from `start_action = start` is left alone). **Up** = every child SA
`INSTALLED`; the address shown is the virtual IP the gateway assigned (Mode Config,
`vips = 0.0.0.0`). A child SA that disappears is a lost tunnel, like any other type.

**Credential and OTP.** Optional, like the other types. With a username set, the agent
adds one EAP secret to the staged file (`id` = username, `secret` = password, with OTP on
followed by the code — typed, or generated from the secret), so the username/password do
not have to live in the pasted file; the code is removed from the staged file as soon as
charon has loaded it. Leave Credential off when your `secrets { }` already has them.

A FortiClient "IPsec VPN" profile (IKEv2, pre-shared key, EAP "Save login", Mode Config,
DH 19, the screens with Phase 1 / Phase 2) looks like this:

```
connections {
  forti {
    version = 2                          # IKE: Version 2
    remote_addrs = 203.0.113.9           # Remote Gateway
    proposals = aes128-sha256-ecp256, aes256-sha256-ecp256   # Phase 1; DH 19 = ecp256
    rekey_time = 86400s                  # Phase 1 Key Life
    dpd_delay = 30s                      # Dead Peer Detection
    vips = 0.0.0.0                       # Address Assignment: Mode Config
    local-1 {
      auth = psk                         # Authentication Method: Pre-shared key
      id = STT-02                        # Local ID
    }
    local-2 {
      auth = eap-mschapv2                # Authentication (EAP); username/password from Credential
      eap_id = alice
    }
    remote {
      auth = psk
    }
    children {
      forti {
        remote_ts = 0.0.0.0/0            # or the subnets behind the gateway
        esp_proposals = aes128-sha256-ecp256, aes256-sha256-ecp256  # Phase 2 + PFS DH 19
        rekey_time = 43200s              # Phase 2 Key Life (seconds)
      }
    }
  }
}
secrets {
  ike-1 {
    secret = "the pre-shared key"
  }
}
```

NAT Traversal is automatic (UDP 500, moving to 4500 when a NAT is seen); Replay Detection
is on by default. **Not verified against a real FortiGate yet:** whether it wants PSK then
EAP as two rounds (`local-1` + `local-2`, above) or a single `local { auth = eap-… }`, and
which EAP method (`eap-mschapv2` is the common one) depends on the gateway; the session
log shows charon's side of the negotiation. EAP methods come from
`libcharon-extra-plugins`, which the image installs.

- The container needs the host kernel's IPsec (xfrm) support, present on normal Linux
  hosts; `cap_add: NET_ADMIN` (already set) lets charon install the SAs and routes.
- No Server field: `remote_addrs` in the file is what is dialled.
- `swanctl` is in the container for anything by hand:
  `docker exec VPN-<name> swanctl --list-sas`.

## Credentials and one-time codes

The dialog has two switches, each showing its own fields:

- **Credential → enable credential input**: Username and Password. Off = the
  connection has none, and a stored password is cleared on save.
- **OTP → enable otp mode**: the server asks for a one-time code. **OTP Secret** is
  optional: a TOTP seed (base32, as an authenticator app gets it) or the `otpauth://`
  link from its QR code.

| OTP | secret | code |
|---|---|---|
| off | — | never asked; connects at container start |
| on | empty | asked in the OTP card; never restarts by itself |
| on | set | generated in the container by [quick-gotp](https://github.com/onixldlc/quick-gotp) (`--temp --secret … --one-time`), a fresh one when fewer than 3 s of the current one are left; connects at container start and restarts on its own |

The secret is saved as `otp.secret` in `creds/<name>.json` (mode 600) and never sent back
to the browser; an empty box on an edit keeps it, switching OTP off removes it. A typed
code is never stored: it goes to the agent in the request body and is used once.

An **OTP connection without a secret never restarts by itself**: its compose service is
generated with `restart: "no"` and its profile with auto-restart off, because a retry only
ever meets another code prompt with nobody there to answer it. The rest keep
`restart: unless-stopped`.

## Start, step by step

**Start** needs a container engine: MulVCM drives everything through the engine, so the
host socket has to be bind-mounted in (`${DOCKER_SOCK:-/var/run/docker.sock}` in
`docker/docker-compose.yml`). MulVCM checks for it every 10 s and reports at
`GET /api/engine` plus an `engine` event on `/api/events`; without it **Start** and
**Restart** are greyed out, the header shows `no docker`, and the API answers `503`
instead of failing deep inside the container.

1. `compose up -d --build <name>`: creates the container, and the rebuild makes a
   regenerated connector folder take effect. Already up and unchanged is a no-op, and the
   build log streams into the session log. A deleted `docker-compose.yml` is written
   again from `creds/*.json`.
2. `POST /up` to the agent with the connection file.
3. `needs_otp` → the OTP card; what you type goes to `POST /otp`, and a rejected code
   just asks again (except openvpn manual OTP, see above). `cert_mismatch` → the "cert
   changed" card.
4. `up` → connected. MulVCM then follows the agent's `/events`, so a tunnel that dies is
   reported at once instead of showing a stale "connected"; with auto-restart on it is
   started again.

**Stop** is `POST /down`: the tunnel goes, the container stays.
## Isolation

A VPN is there to keep a network apart, so by default nothing in one VPN can reach
another through MulVCM's setup:

- **one network per connector** (`mulvcm-<name>`), created by compose with
  `isolate: strict`: podman drops traffic between it and every other network; Docker
  keeps bridge networks apart on its own;
- **no proxy**: no microsocks, no SOCKS port — a VPN is not proxied anywhere;
- **nginx on `127.0.0.1` only**: a connector cannot reach another's nginx through a
  host address;
- **the agent's API on the container's loopback only**; MulVCM uses `docker exec`.

Not covered: a connector can still reach the host's own addresses and the internet
outside its tunnel (whatever the host's firewall allows), and on rootless podman a
container may reach the host's loopback through `host.containers.internal` — firewall
the host if a VPN peer must not get there.

### `DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION` (DANGEROUS, off by default)

Turns the isolation off and brings back the shared setup: microsocks (SOCKS5 into each
VPN) published on a host port (from 12080 up), one `mulvcm` network for every connector
and MulVCM, the agent's API on that network, nginx published on every host address.
Anyone who can reach one connector can then reach all of them. Only exactly `true` turns
it on; it is in no compose file — add it to the `mulvcm` service yourself:

```yaml
services:
  mulvcm:
    environment:
      DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION: "true"
```

At every start MulVCM rewrites the connections, Dockerfiles and compose file to match
the switch, either way; a connector changes on its next **Start**, which rebuilds it.

## Terminals (DANGEROUS, off by default)

One optional module that brings in two of your own projects:
[node-terminal](https://github.com/onixldlc/node-terminal) (the shell server) and
[web-terminal](https://github.com/onixldlc/web-terminal) (the terminal in the browser).

> **It undoes what the VPNs are for.** Each VPN keeps a network apart; this puts a
> shell in every one of them and a single web page in front of all of them. Whoever
> gets that page and a node token is inside every VPN at once. Leave it off unless
> you need it, and never publish the ports beyond `127.0.0.1`.

One variable switches on both, and only when it is exactly `true` (any other value is
ignored, with a warning in MulVCM's log). It is in no compose file on purpose — to
switch it on, add it to the `mulvcm` service yourself:

```yaml
services:
  mulvcm:
    environment:
      DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS: "true"
```

At every start MulVCM brings everything in line with the switch, whichever way it was
flipped.

**node-terminal**, in every connector:

- Each `creds/<name>.json` gets a `terminal` section (its own token, and
  `allowOrigin` = web-terminal's page) and a `127.0.0.1:<from 17022>:7022` line in
  `ports.publish`.
- Each connector Dockerfile copies the static binary out of node-terminal's image, adds
  `openssh-client`, `lrzsz` and `less`, and creates a `terminal` user (uid 1000).
- Each compose service publishes the port on `127.0.0.1` only and sets
  `net.ipv4.ping_group_range=1000 1000` so `ping` works in the shells (that gid only:
  a wider range is refused by rootless podman, whose containers then fail to start).
- The agent runs node-terminal as that user (never root). The token goes in through
  `NODE_TERMINAL_TOKEN`, not the command line, and `--allow-origin` limits it to the
  web-terminal page.

**web-terminal**, started by MulVCM:

- MulVCM adds a `web-terminal` service to the generated `docker-compose.yml` and runs
  `compose up -d web-terminal` at its own start. It listens on `127.0.0.1:8443` with a
  self-signed certificate of its own.
- MulVCM shows a red **Terminal** tab: web-terminal in an iframe, and each connection's
  address (`localhost:<port>`) and token (hidden until you click **show**), for
  web-terminal's **Add Server**.
- Before the iframe works, open `https://localhost:8443/` in its own tab once and
  accept the certificate. Then press **Trust Certificate** in web-terminal for each node.

Switched off, it all goes again: the sections, ports and binaries are removed, the
service is dropped and the `mulvcm-web-terminal` container is removed. Connector
changes reach a container on its next **Start**, which rebuilds it.

| variable | default |
|---|---|
| `DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS` | off (unset) |
| `NODE_TERMINAL_IMAGE` | `ghcr.io/onixldlc/node-terminal:v0.2.0r1` |
| `WEB_TERMINAL_IMAGE` | `ghcr.io/onixldlc/web-terminal:v0.2.0` |
| `WEB_TERMINAL_PORT` | `8443` (published on `127.0.0.1`) |
| `WEB_TERMINAL_URL` | `https://localhost:<port>/` — where the browser opens it; also the only origin node-terminals accept |

### TCP/UDP through the VPN (nginx stream)

`connector/<name>/nginx/*.conf` is loaded inside `http { }`, so a `stream { }` block there
fails (`"stream" directive is not allowed here` / `unknown directive "stream"`). TCP and
UDP proxies go in `connector/<name>/nginx/stream/*.conf` instead: bare `server { }`
blocks, which the image includes in a top-level `stream { }` (`libnginx-mod-stream`).
Saving one reloads nginx like any other conf. Example, ssh to a host behind the VPN:

```nginx
# nginx/stream/ssh.conf
server {
    listen 2222;
    proxy_pass 10.0.137.10:22;
    proxy_timeout 1h;
}
```

plus `127.0.0.1:2222:2222` in the connection's Ports, then `ssh -p 2222 user@127.0.0.1`.
Connectors built before this need a rebuild (`compose up -d --build <name>`).

## Proxies tab (nginx sidecars)

Found automatically: any container whose image contains `nginx` (or labelled
`mulvcm.nginx=true`) that bind-mounts something from `services/` into `/etc/nginx`.

- **Save & reload**: writes the file, runs `nginx -t` in the sidecar; OK → `nginx -s reload`.
  Test fails → the previous file is restored (a restart never boots a broken config), the
  error is shown, your edit stays in the editor.
- **+ New conf**: new file in a mounted dir, pre-filled with a reverse-proxy `server {}`.
- nginx resolves upstream names with Docker's DNS at load time. For names that only exist
  behind the VPN: `resolver <vpn-dns-ip>;` + `proxy_pass $var;` (example in the template).

## openconnect prompt handling (hand-made profiles)

Profiles added without a `creds/` file run a raw openconnect through `docker exec` and are
answered prompt by prompt:

openconnect writes prompts without a trailing newline; the unterminated last line counts as
a prompt once output pauses for 250 ms and it ends in `:`, `?` or `>`.

| prompt text matches | action |
|---|---|
| `Enter 'yes' to accept` | cert card with the fingerprint openconnect printed. **Pin** = save + restart with `--servercert`; **Accept once** = `yes`; **Reject** = `no` + stop. *auto-pin* skips the card. |
| `certificate didn't match: pin-sha256:…` (on exit) | "cert changed" card, re-pin + restart |
| `group` | the profile's group, else a card with the `[a\|b]` choices as buttons |
| `username` / `login:` | the profile's username (once), else ask |
| first `password` | the profile's password (once), else ask (masked) |
| `otp`/`token`/`code`/`response`/`second`/`verif`/… or a 2nd `password` | ask (OTPs come by mail/SMS, nothing is generated) |
| anything else ending in `:` | generic input card |

Auto-restart restarts openconnect with backoff 2 s → 60 s when it exits on its own. It is
on for connections with no OTP and off for the rest. The tab title counts waiting connections;
**Notify** turns on desktop notifications.

## Configuration (env of the mulvcm container)

| var | default | |
|---|---|---|
| `PORT` | `8080` | |
| `TOKEN` | `auto` | `auto` = generated once, stored in `/data/token`, printed as a `?t=` link on every start |
| `WORKSPACE` | `/services` | dir the editor and compose jobs work in |
| `HOST_WORKSPACE` | auto | host path of `/services`, only if auto-detection fails |
| `DATA_DIR` | `/data` | `profiles.json` (mode 600) and `token` |
| `DOCKER_BIN` | `docker` | CLI used for `exec`, `ps`, `inspect`, `build` |
| `COMPOSE_CMD` | `$DOCKER_BIN compose` | e.g. `podman-compose` |
| `CERT_HOSTS` | — | extra names for the connectors' nginx certificate, comma separated (`*.vcm.example.com`, IPs); `localhost`, `mulvcm`, `127.0.0.1` are always in |
| `RUNNER` | `docker` | `docker` or `podman` (empty = docker); `podman` adds `:z` (`:ro,z`) to every bind mount in the generated `services/docker-compose.yml`; `compose.podman.yml` sets it |
| `MULVCM_IMAGE` | `ghcr.io/onixldlc/mulvcm:latest` | MulVCM's own image; connector builds copy the agent out of it (`localhost/mulvcm:dev` in compose.dev.yml — fully qualified, so podman does not ask which registry) |
| `DANGEROUS_PROXY_TUN_DISABLE_VPN_NETWORK_ISOLATION` | off | see [Isolation](#isolation) |
| `DANGEROUS_TERMINAL_BRIDGES_ALL_VPN_NETWORKS` | off | see [Terminals](#terminals-dangerous-off-by-default) |
| `AGENT_NETWORK` | `mulvcm` | network MulVCM and the connectors share; created and joined on first Start |

## Notes / tested

- Run end to end on rootless podman 4.9.3 (compat socket, Docker Compose v5) against lab
  servers: openvpn (OpnSOCKS), sshd (sshSOCKS), ocserv with password + OTP (openconnect 9.12).
  Verified there with the earlier shell-script connectors: deploy + host-path trick,
  connector builds, self-signed cert → pin → restart, password auto, OTP typed from the UI
  card, wrong OTP → re-prompt, SOCKS through each tunnel, sidecar save / `nginx -t`
  revert / host port through the tunnel. Not tested: a real FortiGate/Cisco head-end.
- **mulvcm-agent** replaced those scripts and is so far only tested against fake clients
  (`cd agent && go test ./...`: every type up/down, OTP card → code → up, codes from a
  secret, cert mismatch, a dropped tunnel, microsocks restart, token check, log follow)
  and against MulVCM's client outside a container. Not yet run in a real connector
  container or against a real VPN server.
- **Podman engine** (detected from `docker version`), two workarounds kick in:
  - podman reports network *names* as `NetworkID`, so compose recreated every container on
    every `up`. Compose jobs go through a small socket shim (`/run/mulvcm/docker.sock`) that
    rewrites them to real IDs.
  - podman won't remove a container while a sidecar shares its netns. Before `up`/`create`
    MulVCM removes the sidecars of containers compose will recreate (from `--dry-run`; with
    `--build`/`--pull` all of them) and lets compose recreate them. The job log says which.
- The openconnect connector uses alpine 3.21 with only the microsocks binary copied from
  `onixldlc/microsocks`: openconnect on alpine 3.18 fails with
  `Error relocating /usr/lib/libpskc.so.0: xmlSecCryptoAppKeyLoad: symbol not found`.
- Secrets (`creds/*.json`, `profiles.json`) are plaintext, mode 600; base64 is encoding, not
  encryption.
- Generated connectors keep running when MulVCM stops (the agent owns the tunnel). Hand-made
  profiles still run a raw openconnect through `docker exec`: Stop sends it `SIGINT` via
  `pkill`, and stopping MulVCM disconnects those; tick *start when MulVCM starts* for them.
- If a VPN **container** restarts (e.g. OpnSOCKS halts when openvpn fails), its sidecar is
  left in the dead netns: restart the sidecar too (Compose → `restart corp-openvpn-nginx`).
- **sshSOCKS has no sidecar**: it runs `ssh -D` with microsocks behind proxychains, so nothing
  in its netns routes through SSH. For nginx it would need `ssh -L` forwards or `ssh -w`.
- VPNs pushing routes over Docker's bridge range (172.16.0.0/12) break replies to other stacks.
- Anyone with the token can run arbitrary docker commands on the host (that's the point).
  Keep 8080 off the public internet.

## Repo layout

```
scripts/ copy-static.mjs: index.html, style.css and Monaco's vs/ into dist/web
agent/   mulvcm-agent (Go, stdlib only): the program in every connector container
src/     server: main.ts routes, vpn.ts sessions, agent.ts the agent's client,
         connfile.ts creds/<name>.json, connectors.ts profile linking,
         scaffold.ts connector files, sidecars.ts (parked), files.ts, jobs.ts, store.ts
web/     UI: index.html, style.css, app.ts
docker/  Dockerfile (also builds the agent), entrypoint.sh (host-path alias),
         docker-compose.yml (deploy), compose.dev.yml (local build),
         compose.podman.yml (rootless socket), compose.nosock.yml (no engine)
```
