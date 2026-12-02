#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[ -f .env ] || cp .env.example .env

HOST_UID="${SUDO_UID:-$(id -u)}"
HOST_GID="${SUDO_GID:-$(id -g)}"

set_env_default() {
  local key="$1" value="$2"
  if grep -q "^${key}=" .env; then
    local current
    current="$(sed -n "s/^${key}=//p" .env | tail -n 1)"
    if [ -z "$current" ]; then
      sed -i "s/^${key}=.*/${key}=${value}/" .env
    fi
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
}

set_env_default PUID "$HOST_UID"
set_env_default PGID "$HOST_GID"

mkdir -p config data/images models/whisper voices

# When invoked through sudo, give the caller ownership of persistent bind
# mounts. A non-root caller already owns the directories it just created.
if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_UID:-}" ]; then
  chown -R "$HOST_UID:$HOST_GID" config data models voices
fi

# Compose declares this as an external network so Avrone and Grok can attach
# across separate Compose projects. It must be internal: no external routing.
BRIDGE_NETWORK="$(sed -n 's/^AVRONE_BRIDGE_NETWORK=//p' .env | tail -n 1)"
BRIDGE_NETWORK="${BRIDGE_NETWORK:-avrone-grok-bridge}"
command -v docker >/dev/null || { echo "Docker is required to prepare the bridge network" >&2; exit 1; }
if docker network inspect "$BRIDGE_NETWORK" >/dev/null 2>&1; then
  INTERNAL="$(docker network inspect --format '{{.Internal}}' "$BRIDGE_NETWORK")"
  [ "$INTERNAL" = "true" ] || {
    echo "Refusing non-internal Docker network: $BRIDGE_NETWORK" >&2
    exit 1
  }
else
  docker network create --driver bridge --internal "$BRIDGE_NETWORK" >/dev/null
fi

printf 'Prepared Grok Bot bind mounts for uid=%s gid=%s; bridge network=%s (internal)\n' "$HOST_UID" "$HOST_GID" "$BRIDGE_NETWORK"
