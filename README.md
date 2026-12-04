# MulVCM — Multi VPN Connection Manager

One web page (port 8080) for running many VPN connections side by side and using them:

- **connectors**: one folder per VPN under `connector/<name>/` (Debian `Dockerfile` +
  the login scripts) with its credentials in `creds/<name>.env`, and a `docker-compose.yml`
  generated from them. Each container runs
  [microsocks](https://github.com/rofl0r/microsocks) as PID 1 with the VPN client beside it, so
  the SOCKS5 port stays up across reconnects. Two kinds of connection:
  **openconnect** (Cisco AnyConnect, GlobalProtect, Juniper, …) and **openvpn**, which
  takes a `.ovpn` file — the shape of
  [OpnSOCKS](https://github.com/onixldlc/OpnSOCKS), with nginx added and the same
  scripts and exit codes as the openconnect one.
- **nginx sidecars**: a reverse proxy *inside* each VPN's network, so nginx reaches Kibana &
  co. directly (nginx can't proxy through SOCKS). Config edited, `nginx -t`-checked and
  hot-reloaded from the **Proxies** tab.
- **interactive openconnect**: started from the **VPNs** tab inside its connector container,
  with live answers to what it asks:
  - unknown / self-signed cert → **Trust & pin, restart** (saves `--servercert pin-sha256:…`
    and restarts openconnect with it); pinned cert changed → re-pin in one click
  - password / username / group → from `creds/<name>.env`, or asked in the UI
  - OTP / token / `Response:` / second `Password:` → asked in the UI (browser notification);
    codes arrive by mail, so a human types them
  - anything else → raw stdin line
- **generated files**: **VPNs → + New** (or editing a connection) writes
  `connector/<name>/{Dockerfile, start.sh}`, `creds/<name>.env` and the connection's service
  in `docker-compose.yml`, on a free host port. Untick **has OTP** and the container dials
  the VPN by itself when it starts (`OC_HAS_OTP=0` + a password).
- **files**: a collapsible workspace tree and the real VS Code editor
  ([Monaco](https://github.com/microsoft/monaco-editor), bundled into the image, no CDN)
  with syntax highlighting for Dockerfile / YAML / shell / .env, find & replace,
  multi-cursor and ctrl+S to save.

TypeScript, Node 22, no runtime dependencies (stdlib `http` + server-sent events); Monaco
is a build-time dependency, served from the image as static files.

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
  connector/<name>/              ← Dockerfile + login scripts per connection
  connector/<name>/nginx/        ← your nginx config    (never regenerated)
  connector/<name>/openvpn/      ← your .ovpn, type openvpn (never regenerated)
  creds/<name>.env               ← its credentials (mode 600)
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

## Using it

Only **VPNs** and **Files** are live right now; Proxies and Compose are parked while the
connector flow is being rebuilt.

1. **VPNs → + New**: Name, **VPN type** (openconnect or openvpn), Server, Protocol
   (openconnect only), the **OpenVPN config** (openvpn only — the `.ovpn` or base64 of
   it), Container name (empty = `VPN-<name>`), Username, Password, **has OTP** — leave it
   ticked when the server asks for a one-time code, untick it for a VPN that can log in
   with just the password — and, for openvpn, **manual OTP**.
   The name is shown the way you type it (`Corp-VPN`), while `<name>` below is its
   lowercase form (`corp-vpn`): a docker image reference cannot hold a capital, so the
   folder, the `.env`, the compose service and the image all use it. Two names that
   differ only in case are therefore the same connection and the second one is refused.
   The typed name lives in `OC_NAME`, so it survives a restart; renaming a connection
   is not supported — the files are named after it — but changing its case is.
2. Saving writes the connection's files — nothing is built or started:

   ```
   connector/<name>/Dockerfile   Debian + openconnect + microsocks
   connector/<name>/start.sh     PID 1 of that container
   creds/<name>.env              credentials, mode 600
   docker-compose.yml            regenerated: one service per connection
   ```

3. **Files** → edit `creds/<name>.env` as things come up: `OC_AUTHGROUP`, a pinned
   `OC_SERVERCERT`, `OC_EXTRA_ARGS`, `OC_VERBOSE=1` for `-v` debug, `OC_HAS_OTP=0`
   when the VPN needs no one-time code and should dial out by itself at container start.
4. From the workspace: `docker compose up -d --build <name>`. Then **Start** in the VPNs
   tab: MulVCM execs openconnect inside the container and shows the certificate / OTP
   prompts.

## Workspace layout

```
connector/<name>/        Docker/Dockerfile + bin/*.sh — regenerated on every save
connector/<name>/nginx/  your own nginx config: never generated, mounted into the container
creds/<name>.env    its credentials — the source of truth MulVCM reads and writes
docker-compose.yml  generated from every creds/*.env, one service each
```

MulVCM owns all of these: creating or editing a connection rewrites its `Dockerfile`,
`start.sh` and `docker-compose.yml`, so hand edits to those three are replaced on the next
save. The `.env` is only touched key by key, and editing or deleting a `creds/*.env` from
the **Files** tab regenerates the compose file too.

Any `creds/*.env` with an `OC_SERVER` line is a connection: MulVCM lists it under that
file's name and execs openconnect into `OC_CONTAINER` (default `VPN-<name>`). Drop a
`.env` in there by hand and it shows up. **Delete** in the VPNs tab stops openconnect and
removes the whole connection: `creds/<name>.env`, `connector/<name>/` and its compose
service. The container itself is left running — `docker rm -f <container>` if you want it
gone too.

`OC_SERVER`, `OC_PROTOCOL`, `OC_CONTAINER`, `OC_USER`, `OC_PASSWORD`, `OC_HAS_OTP`,
`OC_AUTHGROUP`, `OC_SERVERCERT`, `OC_SOCKS_PORT`, `OC_EXTRA_ARGS`, `OC_VERBOSE` are re-read
at every start, so changing
one needs no restart of MulVCM. **Trust & pin** writes `OC_SERVERCERT` back.

`entrypoint.sh` is PID 1: it pins the certificate if that has not happened yet, runs
`/run.sh` when the connection has no OTP step, then execs microsocks — so a non-OTP VPN
connects on a plain `compose up`, and everything else idles until a code arrives.

### One-time codes without an interactive shell

Logging in is split in two, which is what lets a code be handed in from outside:

1. `openconnect --authenticate` runs the whole login form — password on the first line of
   stdin, the code on the second — and prints a session cookie.
2. `openconnect --cookie-on-stdin` brings the tunnel up from that cookie.

The cookie is kept in `/var/lib/vpn/auth.sh` inside the container, so a tunnel that drops
comes back **without a new code** for as long as the server honours it; `start.sh` tries
that first on every container start.

With no code available the container does not poll and does not retry — microsocks simply
keeps it alive and idle, waiting for a code.

Login is three standalone scripts, one per step, each runnable on its own:

| script | does | exits |
|---|---|---|
| `start.sh` | pin the server certificate -> `/var/lib/vpn/servercert` | `0` pinned, `1` no fingerprint |
| `run.sh [code]` | reuse the dumped cookie, else log in (with the code when given), dump the cookie -> `/var/lib/vpn/cookie`, open the tunnel | `0` up, `10` needs a code, `11` certificate changed, `1` failed |
| `set-otp.sh <code>` | stop the tunnel, then `run.sh <code>` | as `run.sh` |
| `entrypoint.sh` | PID 1: pin, connect when no code is needed, start nginx, exec microsocks | — |

They live in `connector/<name>/bin/`, are installed into `/usr/local/bin`, and are about
100 lines in total, so `docker exec <container> run.sh` is enough and each one reads end
to end.

### OpenVPN connections

Pick **openvpn** as the VPN type and the connector is built around `openvpn` instead,
with the same script names, the same exit codes and the same nginx and microsocks
around it, so MulVCM drives both identically:

| script | does | exits |
|---|---|---|
| `start.sh` | copy the first `.ovpn` from `/etc/openvpn/mulvcm` (or `OVPN_CONFIG`) to `/var/lib/vpn/client.ovpn`, make sure `/dev/net/tun` is there | `0` ready, `1` no config |
| `run.sh [code]` | write `/var/lib/vpn/auth` (user, then password with the code appended), run `openvpn`, wait for `Initialization Sequence Completed`, print the tun address | `0` up, `10` needs a code, `1` failed |
| `set-otp.sh <code>` | stop the tunnel, then `run.sh <code>` | as `run.sh` |

The config: paste it into the dialog's **OpenVPN config** box — the `.ovpn` itself or
base64 of it (OpnSOCKS' `CONFIG_BASE64`), whichever you were handed. It is saved to
`connector/<name>/openvpn/client.ovpn`, mode 600, and that folder and `nginx/` are the
two a save never touches, so the config survives every regeneration and is mounted into
the container instead of being baked into the image. An empty box on an edit keeps the
config that is there; you can also drop a file in the folder or edit it in the Files tab.
Text that is neither a config nor base64 of one is refused before anything is written.

Two OTP switches:

| | code is | retry |
|---|---|---|
| **has OTP** off | never asked; the tunnel comes up at container start | n/a |
| **has OTP** + **manual OTP** | written next to the password (`pw123456`), which is what an OpenVPN server with a token wants | none: openvpn made its one attempt, Start runs the lot again |
| **has OTP**, manual off | written on its own line, for a server that asks a separate challenge | a rejected code is asked again |

`OVPN_OTP_MANUAL` in the `.env` is the same switch. One attempt is enough for the manual
case because an OpenVPN connection has no cookie to reuse and no certificate to pin —
there is nothing a retry could resume from.

Also:

- The server field is optional: openvpn uses the `remote` in the `.ovpn`. There is no
  certificate pinning step either, since the config carries its own CA.
- The auth file is deleted right after a login that used a code, and kept for a
  connection with no OTP so a reconnect can re-read it.
- `OC_USER`, `OC_PASSWORD`, `OC_HAS_OTP` and `OC_EXTRA_ARGS` work the same as for an
  openconnect connection; `OC_EXTRA_ARGS` goes to `openvpn`.

**Start** needs a container engine: MulVCM drives everything with `docker exec`, so the
host socket has to be bind-mounted in (`${DOCKER_SOCK:-/var/run/docker.sock}` in
`docker/docker-compose.yml`). MulVCM checks for it every 10 s and reports at
`GET /api/engine` plus an `engine` event on `/api/events`; without it **Start** and
**Restart** are greyed out, the header shows `no docker`, and the API answers `503`
instead of failing deep inside the container.

**Start** in the VPNs tab drives exactly that, so nobody needs a shell:

1. `compose up -d --build <name>` first: the scripts run with `docker exec`, so the
   container has to exist, and the rebuild makes a regenerated connector folder take
   effect. Already up and unchanged is a no-op, and the build log streams into the
   session log. A deleted `docker-compose.yml` is written again from `creds/*.env`.
2. `start.sh` when nothing is pinned yet, then `run.sh`.
3. On `10` the OTP card appears. What you type is answered with
   `docker exec -i <container> /set-otp.sh` (the code goes in on stdin, never in a process
   list or the log), and a rejected code just asks again.
4. Connected sessions are watched every 15 s with `pgrep -x openconnect` in the container,
   so a tunnel that dies is reported instead of showing a stale "connected".

How many times openconnect runs:

| | runs |
|---|---|
| first login | 3 — `/start.sh` reads the certificate, then one run each to authenticate and open the tunnel |
| later logins | 2 — authenticate, open the tunnel |
| cookie still valid | 1 — open the tunnel |

### Server certificates

The first login has no pin to check against, so `/start.sh` asks the server for its
certificate (`openconnect --authenticate --non-inter`, which prints the `--servercert`
line it wants), keeps the fingerprint and prints `SERVERCERT=pin-sha256:...`. MulVCM
writes that into `creds/<name>.env`. Trust on first use — the fingerprint is in the
session log, so it can be checked against what the VPN owner published.

A pin that **stops** matching is never replaced on its own: the script exits `11`, the
"cert changed" card shows the new fingerprint, and only **Trust & pin** writes it to the
`.env` and retries.

A code is never stored: it is passed to `set-otp.sh` as an argument (or on stdin) and
used once. If the login fails because the certificate changed, the code is gone with it —
**Trust & pin** then asks for a fresh one.

By hand, the same thing:

```sh
docker exec <container> start.sh
docker exec <container> run.sh
docker exec <container> set-otp.sh 123456
echo 123456 | docker exec -i <container> set-otp.sh
```

`set-otp.sh` writes the code to `~/.otp`, uses it once, wipes the file, then runs the same
two steps `start.sh` would have. microsocks is never restarted.

An **OTP connection never restarts by itself**: its compose service is generated with
`restart: "no"` and its profile with auto-restart off, because a retry only ever meets
another code prompt with nobody there to answer it. Connections with `OC_HAS_OTP=0` keep
`restart: unless-stopped`.

## Proxies tab (nginx sidecars)

Found automatically: any container whose image contains `nginx` (or labelled
`mulvcm.nginx=true`) that bind-mounts something from `services/` into `/etc/nginx`.

- **Save & reload**: writes the file, runs `nginx -t` in the sidecar; OK → `nginx -s reload`.
  Test fails → the previous file is restored (a restart never boots a broken config), the
  error is shown, your edit stays in the editor.
- **+ New conf**: new file in a mounted dir, pre-filled with a reverse-proxy `server {}`.
- nginx resolves upstream names with Docker's DNS at load time. For names that only exist
  behind the VPN: `resolver <vpn-dns-ip>;` + `proxy_pass $var;` (example in the template).

## openconnect prompt handling

openconnect writes prompts without a trailing newline; the unterminated last line counts as
a prompt once output pauses for 250 ms and it ends in `:`, `?` or `>`.

| prompt text matches | action |
|---|---|
| `Enter 'yes' to accept` | cert card with the fingerprint openconnect printed. **Pin** = save + restart with `--servercert`; **Accept once** = `yes`; **Reject** = `no` + stop. *auto-pin* skips the card. |
| `certificate didn't match: pin-sha256:…` (on exit) | "cert changed" card, re-pin + restart |
| `group` | `OC_AUTHGROUP` / form, else a card with the `[a\|b]` choices as buttons |
| `username` / `login:` | `OC_USER` / form (once), else ask |
| first `password` | `OC_PASSWORD` / form (once), else ask (masked) |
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

## Notes / tested

- Run end to end on rootless podman 4.9.3 (compat socket, Docker Compose v5) against lab
  servers: openvpn (OpnSOCKS), sshd (sshSOCKS), ocserv with password + OTP (openconnect 9.12).
  Verified: deploy + host-path trick, connector builds, self-signed cert → pin →
  `OC_SERVERCERT` written → restart, password auto, OTP typed from the UI card, wrong OTP →
  401 → re-prompt, SOCKS through each tunnel, sidecar save /
  `nginx -t` revert / host port through the tunnel. Not tested: a real FortiGate/Cisco head-end.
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
- Secrets (`.env`, `profiles.json`) are plaintext, mode 600; base64 is encoding, not encryption.
- Stop sends `SIGINT` (clean logout) to openconnect *inside* the container via `pkill`;
  start kills any orphan from a previous MulVCM run. Stopping MulVCM disconnects its
  openconnect sessions (stdin can't be re-attached); tick *start when MulVCM starts* for those.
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
src/     server: main.ts routes, vpn.ts openconnect sessions, connectors.ts .env linking,
         scaffold.ts connector files, sidecars.ts (parked), files.ts, jobs.ts, store.ts
web/     UI: index.html, style.css, app.ts
docker/  Dockerfile, entrypoint.sh (host-path alias), docker-compose.yml (deploy),
         compose.dev.yml (local build)
```
