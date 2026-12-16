#!/bin/sh
set -eu

WS="${WORKSPACE:-/services}"
# connector/<name>/ holds a Dockerfile + mulvcm-agent, creds/<name>.json the connection
mkdir -p "$DATA_DIR" "$WS/connector" "$WS/creds"
# Files MulVCM writes take the owner of their folder, so these two belong to whoever
# owns ./services, not to root (rootful Docker); an older start may have left them root's
WS_OWNER="$(stat -c '%u:%g' "$WS")"
for d in "$WS/connector" "$WS/creds"; do
  if [ "$(stat -c '%u' "$d")" = 0 ] && [ "$WS_OWNER" != "0:0" ]; then
    chown "$WS_OWNER" "$d"
  fi
done

if ! docker version >/dev/null 2>&1; then
  echo "mulvcm: WARNING: '${DOCKER_BIN:-docker}' cannot reach the engine socket (/var/run/docker.sock)." >&2
  echo "mulvcm: compose/exec features will fail until the socket is mounted." >&2
fi

# ------------------------------------------------------ host path of /services
# docker compose runs in here, but the engine resolves bind mounts / build contexts
# on the host. Find where /services lives on the host and make that same path
# exist in here (symlink), so relative paths in services/docker-compose.yml mean
# the same thing on both sides.
HOST_WS="${HOST_WORKSPACE:-}"
if [ -z "$HOST_WS" ]; then
  fmt="{{range .Mounts}}{{if eq .Destination \"$WS\"}}{{.Source}}{{end}}{{end}}"
  HOST_WS="$(docker inspect --format "$fmt" "$(hostname)" 2>/dev/null || true)"
fi

if [ -z "$HOST_WS" ]; then
  echo "mulvcm: WARNING: could not find the host path of $WS (set HOST_WORKSPACE=/abs/host/path)." >&2
  echo "mulvcm: relative paths in compose files may resolve to the wrong place." >&2
  export WORKSPACE="$WS"
elif [ "$HOST_WS" = "$WS" ]; then
  export WORKSPACE="$WS"
elif [ -e "$HOST_WS" ] && [ ! -L "$HOST_WS" ]; then
  echo "mulvcm: WARNING: host path $HOST_WS already exists inside the container, cannot alias it." >&2
  export WORKSPACE="$WS"
else
  mkdir -p "$(dirname "$HOST_WS")"
  ln -sfn "$WS" "$HOST_WS"
  export WORKSPACE="$HOST_WS"
  echo "mulvcm: $WS is $HOST_WS on the host; compose runs from there"
fi

exec node /app/dist/server/main.js
