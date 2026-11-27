# MulVCM — Multi VPN Connection Manager

One web page (port 8080) for running many VPN connections side by side and using them:

- **connectors**: one folder per VPN/tunnel with its `Dockerfile` + `.env`, all wired up in
  one `services/docker-compose.yml`. Ready images such as
  [OpnSOCKS](https://github.com/onixldlc/OpnSOCKS) (openvpn + microsocks) and
  [sshSOCKS](https://github.com/onixldlc/sshSOCKS) (ssh + microsocks) are used as they are.
- **nginx sidecars**: a reverse proxy *inside* each VPN's network, so nginx reaches Kibana &
  co. directly (nginx can't proxy through SOCKS). Config edited, `nginx -t`-checked and
  hot-reloaded from the **Proxies** tab.
- **interactive openconnect**: started from the **VPNs** tab inside its connector container,
  with live answers to what it asks:
  - unknown / self-signed cert → **Trust & pin, restart** (saves `--servercert pin-sha256:…`
    and restarts openconnect with it); pinned cert changed → re-pin in one click
  - password / username / group → from the connector `.env`, or asked in the UI
  - OTP / token / `Response:` / second `Password:` → asked in the UI (browser notification),
    or generated from a stored TOTP secret
  - anything else → raw stdin line
- **files + compose**: edit anything under `services/`, run `docker compose …` /
  `docker build …` with live output, base64 a file into a `.env` line in one click.

TypeScript, Node 22, no runtime dependencies (stdlib `http` + server-sent events).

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
services/                        ← filled on first start, never overwritten afterwards
  docker-compose.yml             ← every connector + sidecar (MulVCM → Compose)
  connectors/
    corp-openvpn/     Dockerfile (FROM opnsocks)          .env  CONFIG_BASE64, MICROSOCKS_*   nginx/
    lab-openconnect/  Dockerfile (microsocks+openconnect) .env  OC_SERVER, OC_USER, …          nginx/
    jump-ssh/         Dockerfile (FROM sshsocks)          .env  CONFIG_HOSTS, CONFIG_BASE64 (key)
```

Seeded files take the owner of the `services/` folder, and files MulVCM writes later do
too, so you can also edit everything from the host.

Podman: `mkdir services data` first (podman doesn't create bind-mount dirs) and set
`DOCKER_SOCK=/run/user/$(id -u)/podman/podman.sock` (rootless) or `/run/podman/podman.sock`.
SELinux hosts may need `:z` on the mounts.

> The image `ghcr.io/onixldlc/mulvcm` has to be published first (no CI workflow yet).
> Until then build locally from the repo root:
> `docker compose -f docker/docker-compose.yml -f docker/compose.dev.yml up -d --build`

## Using it

1. **Files** → fill the `.env` of the connectors you use:
   - `corp-openvpn`: **+ New** `connectors/corp-openvpn/client.ovpn`, paste, Save,
     **→ .env base64** (writes `CONFIG_BASE64` into that connector's `.env`).
     The config must carry its own credentials: OpnSOCKS can't answer prompts.
   - `jump-ssh`: `CONFIG_HOSTS`, `CONFIG_USERNAME`, and the key via **→ .env base64**.
   - `lab-openconnect`: `OC_SERVER` (+ `OC_USER`, `OC_PASSWORD`, `OC_TOTP_SECRET` if wanted).
2. **Compose** → `up -d --build` (or `up -d --build corp-openvpn` for just one).
3. **VPNs** → `lab-openconnect` is already listed → **Start**, answer cert / OTP cards.
4. **Proxies** → `corp-openvpn-nginx` / `lab-openconnect-nginx` → set upstreams → **Save & reload**.
5. Other stacks: join network `mulvcm-edge` (`external: true`) and
   `proxy_pass http://corp-openvpn:80;`. SOCKS5 for the browser: `:11080`, `:12080`, `:13080`.

Change a `.env`? Run `compose up -d <connector>` so the container is recreated with it.
(openconnect `OC_*` values are read by MulVCM at each start; no recreate needed.)

## How it fits together

```
browser ──http/SSE──► mulvcm (:8080) ── docker CLI via mounted socket (docker or podman)
                         ├─ compose up/down/build on services/docker-compose.yml
                         ├─ docker exec -i lab-openconnect openconnect …   (stdin/stdout attached)
                         └─ docker exec *-nginx nginx -t / -s reload       (Proxies tab)

other stacks ──(network mulvcm-edge)──┬─► corp-openvpn:80 ──┐ one netns:
                                      │     openvpn + microsocks :1080 (OpnSOCKS)
                                      │     corp-openvpn-nginx  (network_mode: service:corp-openvpn)
                                      │       └─ proxy_pass http://10.20.0.15:5601 → corp tunnel
                                      ├─► lab-openconnect:80 ─┐ one netns:
                                      │     microsocks :1080, openconnect (exec'd by MulVCM)
                                      │     lab-openconnect-nginx
                                      └─► jump-ssh :1080      SOCKS only (ssh -D)
```

- **Sidecars instead of SOCKS for nginx**: nginx can't `proxy_pass` through SOCKS5, and an
  HTTP forward proxy doesn't help for HTTPS upstreams. A sidecar shares the VPN container's
  network namespace, so its upstreams go straight into the tunnel (HTTP, websockets, TLS).
- **openconnect is exec'd, not the entrypoint**: its connector runs microsocks as the main
  process; MulVCM starts openconnect inside it and keeps stdin/stdout, so prompts can be
  answered any time and openconnect can restart (new pin, new OTP) **without restarting the
  container**, so the sidecar keeps its netns.
- **Host paths**: MulVCM runs `docker compose` inside its container, but the engine
  resolves `build: ./connectors/x` and bind mounts on the host. On start MulVCM looks up the
  host path of its `/services` mount (`docker inspect` of itself), symlinks that same path to
  `/services` inside the container and runs compose from there, so relative paths mean the
  same thing on both sides. Override with `HOST_WORKSPACE` if the lookup fails.

## Connectors

Convention: **folder name = `container_name`**.

An openconnect connector is any folder whose `.env` has an `OC_SERVER` line. MulVCM lists
it in **VPNs** automatically (name = folder), execs into the container of the same name,
and reads `OC_SERVER`, `OC_PROTOCOL`, `OC_USER`, `OC_PASSWORD`, `OC_AUTHGROUP`,
`OC_SERVERCERT`, `OC_TOTP_SECRET`, `OC_EXTRA_ARGS` at every start. Non-empty values there win
over the connection form. **Trust & pin** writes `OC_SERVERCERT` back into that `.env`.
Remove the folder (or its `OC_SERVER` line) to remove the connection.

Connections can also be made by hand in the VPNs tab (stored in `data/profiles.json`);
*Container* is the connector container openconnect is exec'd into.

Adding a connector: new folder in `connectors/` with a `Dockerfile` + `.env`, a service in
`services/docker-compose.yml` (plus an `*-nginx` sidecar if you want HTTP into it), `up -d`.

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
| `otp`/`token`/`code`/`response`/`second`/`verif`/… or a 2nd `password` | TOTP (waits for a fresh 30 s window if the code was just used), else ask |
| anything else ending in `:` | generic input card |

Auto-restart (default on) restarts openconnect with backoff 2 s → 60 s when it exits on its
own; if that needs an OTP it waits on the card. The tab title counts waiting connections;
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
  servers: openvpn (OpnSOCKS), sshd (sshSOCKS), ocserv with password + TOTP (openconnect 9.12).
  Verified: deploy + seed + host-path trick, connector builds, self-signed cert → pin →
  `OC_SERVERCERT` written → restart, password auto, OTP typed from the UI card, wrong OTP →
  401 → re-prompt, `OC_TOTP_SECRET` auto-fill, SOCKS through each tunnel, sidecar save /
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
src/     server: main.ts routes, vpn.ts openconnect sessions, connectors.ts .env linking,
         sidecars.ts nginx discovery/test/reload, files.ts, jobs.ts, store.ts, totp.ts
web/     UI: index.html, style.css, app.ts
docker/  Dockerfile, entrypoint.sh (seed + host-path alias), docker-compose.yml (deploy),
         compose.dev.yml (local build)
seed/    services/ tree copied into ./services on first start
```
