#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"
AVRONE_DIR="\${1:-\${AVRONE_DIR:-../avrone-daemon}}"
AVRONE_DIR="$(cd "$AVRONE_DIR" 2>/dev/null && pwd)" || {
  echo "Canonical avrone-daemon checkout not found; set AVRONE_DIR to its checkout path." >&2
  exit 1
}

GROK_ENV="$ROOT/.env"
AVRONE_ENV="$AVRONE_DIR/.env"
NETWORK_DEFAULT="avrone-grok-bridge"

[ -f "$GROK_ENV" ] || cp "$ROOT/.env.example" "$GROK_ENV"
[ -f "$AVRONE_ENV" ] || {
  [ -f "$AVRONE_DIR/deploy/full.env" ] || {
    echo "avrone-daemon/deploy/full.env is missing; cannot prepare the bridge." >&2
    exit 1
  }
  cp "$AVRONE_DIR/deploy/full.env" "$AVRONE_ENV"
}

read_env() {
  local file="$1" key="$2" value
  value="$(awk -v key="$key" 'index($0, key "=") == 1 { sub(/^[^=]*=/, ""); print; exit }' "$file")"
  value="$(printf '%s' "$value" | sed 's/[[:space:]]*#.*$//; s/[[:space:]]*$//')"
  case "$value" in
    TODO*|CHANGE_ME*|placeholder) value="" ;;
  esac
  printf '%s' "$value"
}

usable_token() {
  [ "\${#1}" -ge 32 ] && [[ "$1" != TODO* ]] && [[ "$1" != CHANGE_ME* ]]
}

set_env() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp)"
  awk -v key="$key" -v value="$value" '
    BEGIN { written = 0 }
    index($0, key "=") == 1 {
      if (!written) { print key "=" value; written = 1 }
      next
    }
    { print }
    END { if (!written) print key "=" value }
  ' "$file" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}

GROK_TOKEN="$(read_env "$GROK_ENV" AVRONE_BRIDGE_TOKEN)"
DAEMON_TOKEN="$(read_env "$AVRONE_ENV" AVRONE_BRIDGE_TOKEN)"

if usable_token "$GROK_TOKEN" && usable_token "$DAEMON_TOKEN"; then
  [ "$GROK_TOKEN" = "$DAEMON_TOKEN" ] || {
    echo "Grok and Avrone bridge credentials differ; rotate them to one shared random secret first." >&2
    exit 1
  }
  BRIDGE_TOKEN="$GROK_TOKEN"
elif usable_token "$GROK_TOKEN"; then
  BRIDGE_TOKEN="$GROK_TOKEN"
elif usable_token "$DAEMON_TOKEN"; then
  BRIDGE_TOKEN="$DAEMON_TOKEN"
else
  command -v openssl >/dev/null || { echo "openssl is required to generate a bridge secret." >&2; exit 1; }
  BRIDGE_TOKEN="$(openssl rand -hex 32)"
fi

# Never ship the TODO admin placeholder from deploy/full.env. Preserve an
# intentionally blank admin token, but replace explicit setup placeholders.
ADMIN_TOKEN="$(read_env "$AVRONE_ENV" AVRONE_ADMIN_TOKEN)"
if [[ "$ADMIN_TOKEN" == TODO* || "$ADMIN_TOKEN" == CHANGE_ME* ]]; then
  ADMIN_TOKEN="$(openssl rand -hex 32)"
  set_env "$AVRONE_ENV" AVRONE_ADMIN_TOKEN "$ADMIN_TOKEN"
fi

NETWORK="$(read_env "$GROK_ENV" AVRONE_BRIDGE_NETWORK)"
NETWORK="\${NETWORK:-$(read_env "$AVRONE_ENV" AVRONE_BRIDGE_NETWORK)}"
NETWORK="\${NETWORK:-$NETWORK_DEFAULT}"

set_env "$GROK_ENV" AVRONE_URL "http://avrone:8710"
set_env "$GROK_ENV" AVRONE_BRIDGE_TOKEN "$BRIDGE_TOKEN"
set_env "$GROK_ENV" AVRONE_BRIDGE_NETWORK "$NETWORK"
set_env "$AVRONE_ENV" AVRONE_BRIDGE_TOKEN "$BRIDGE_TOKEN"
set_env "$AVRONE_ENV" AVRONE_BRIDGE_NETWORK "$NETWORK"
set_env "$AVRONE_ENV" AVRONE_PUBLIC_ACCESS "loopback"
set_env "$AVRONE_ENV" AVRONE_PUBLISH_ADDR "127.0.0.1"

if docker network inspect "$NETWORK" >/dev/null 2>&1; then
  INTERNAL="$(docker network inspect --format '{{.Internal}}' "$NETWORK")"
  [ "$INTERNAL" = "true" ] || {
    echo "Refusing to use non-internal Docker bridge network '$NETWORK'." >&2
    exit 1
  }
else
  docker network create --driver bridge --internal "$NETWORK" >/dev/null
fi

printf 'Configured chat-only Grok ↔ Avrone bridge on internal Docker network %s.\n' "$NETWORK"
printf 'Shared credential synchronized in both service environments (value not displayed).\n'
