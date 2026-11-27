#!/bin/sh
set -eu

WS="${WORKSPACE:-/services}"
mkdir -p "$DATA_DIR" "$WS"

if ! docker version >/dev/null 2>&1; then
  echo "mulvcm: WARNING: '${DOCKER_BIN:-docker}' cannot reach the engine socket (/var/run/docker.sock)." >&2
  echo "mulvcm: compose/exec features will fail until the socket is mounted." >&2
fi

# ---------------------------------------------------------------- seed /services
# First start only: copy the default services tree (docker-compose.yml + connectors/).
# Never overwrites; seeded files get the owner of the mounted dir, so they stay
# editable from the host.
if [ ! -e "$WS/docker-compose.yml" ]; then
  echo "mulvcm: seeding $WS"
  owner="$(stat -c '%u:%g' "$WS")"
  for item in /app/seed/services/*; do
    name="$(basename "$item")"
    if [ -e "$WS/$name" ]; then
      echo "mulvcm:   keep existing $name"
      continue
    fi
    cp -r "$item" "$WS/$name"
    chown -R "$owner" "$WS/$name"
    # credentials: owner-only
    find "$WS/$name" -name .env -exec chmod 600 {} +
    echo "mulvcm:   + $name"
  done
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
