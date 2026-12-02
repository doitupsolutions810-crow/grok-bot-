#!/bin/sh
# Sequential launch for the combined AVRONE + Grok Bot system.
# Docker first-boot verification uses the same bounded, crash-aware boot gate
# as verify.sh. Missing AVRONE remains an explicit degraded mode, never a false claim.
set -eu
AVRONE_DIR="${AVRONE_DIR:-../avrone-daemon}"
VERIFY_BOOT_TIMEOUT_SECONDS="${VERIFY_BOOT_TIMEOUT_SECONDS:-3600}"
VERIFY_AVRONE_TIMEOUT_SECONDS="${VERIFY_AVRONE_TIMEOUT_SECONDS:-300}"
LAUNCH_REQUIRE_AVRONE="${LAUNCH_REQUIRE_AVRONE:-false}"
AVRONE_HEALTHY=0

say() { printf '\n=== %s ===\n' "$1"; }

say "0. Preflight"
command -v docker >/dev/null 2>&1 || { echo "docker is required"; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is required"; exit 1; }
docker info >/dev/null 2>&1 || { echo "Cannot access the Docker daemon; check that Docker is running and this user has permission."; exit 1; }

# AVRONE runs on the host, so host Ollama models (if used) are separate from
# the Compose-managed Ollama volume used by Grok Bot. Pull them only for AVRONE.
if [ -d "$AVRONE_DIR" ] && command -v ollama >/dev/null 2>&1; then
  for model in qwen2.5:3b nomic-embed-text; do
    if ! ollama list 2>/dev/null | grep -Fq "$model"; then
      say "pulling host Ollama model $model for AVRONE"
      ollama pull "$model"
    fi
  done
elif [ -d "$AVRONE_DIR" ]; then
  echo "NOTE: host Ollama CLI is unavailable; ensure AVRONE is configured for a reachable model endpoint."
fi

say "1. AVRONE Daemon (canonical container runtime)"
if [ -d "$AVRONE_DIR" ]; then
  # Creates/validates the internal cross-Compose network, synchronizes a
  # dedicated chat-only credential, and leaves the host API bound to loopback.
  bash scripts/setup-avrone-bridge.sh "$AVRONE_DIR"
  (
    cd "$AVRONE_DIR"
    docker compose config --quiet
    docker compose up -d --build
  )
  echo "Avrone Daemon container launched; waiting up to $VERIFY_AVRONE_TIMEOUT_SECONDS seconds for /api/status."
  _i=0
  while [ "$_i" -lt "$VERIFY_AVRONE_TIMEOUT_SECONDS" ]; do
    if curl --connect-timeout 2 --max-time 4 -fsS http://127.0.0.1:8710/api/status -o /tmp/avrone-status.json 2>/dev/null; then
      AVRONE_HEALTHY=1
      echo "Avrone Daemon ready on host loopback; Grok connects over the internal Docker network."
      break
    fi
    _i=$((_i + 5))
    sleep 5
  done
  if [ "$AVRONE_HEALTHY" -ne 1 ]; then
    echo "Avrone Daemon did not become healthy; container logs:"
    (cd "$AVRONE_DIR" && docker compose logs --tail 120 avrone) 2>/dev/null || true
    if [ "$LAUNCH_REQUIRE_AVRONE" = "true" ] || [ "$LAUNCH_REQUIRE_AVRONE" = "1" ]; then
      echo "Combined-system launch blocked by Avrone health gate."
      exit 1
    fi
    echo "WARNING: continuing in Grok Bot-only mode; bridge calls are not verified."
  fi
elif [ "$LAUNCH_REQUIRE_AVRONE" = "true" ] || [ "$LAUNCH_REQUIRE_AVRONE" = "1" ]; then
  echo "AVRONE_DIR=$AVRONE_DIR was not found and LAUNCH_REQUIRE_AVRONE is enabled."
  exit 1
else
  echo "NOTE: canonical avrone-daemon checkout not found — continuing in Grok Bot-only mode."
  sed -i 's/^AVRONE_URL=.*/AVRONE_URL=/' .env
  sed -i 's/^AVRONE_BRIDGE_TOKEN=.*/AVRONE_BRIDGE_TOKEN=/' .env
fi

say "2. Grok Bot (full profile; strict live self-tests gate readiness)"
[ -f .env ] || cp .env.full .env
bash scripts/prepare-volumes.sh
docker compose --profile full up -d --build
./scripts/wait-boot.sh "$VERIFY_BOOT_TIMEOUT_SECONDS"

say "3. Live tests (real inference, Docker exec, browser, squad)"
docker compose exec -T grok-bot node tests/live.test.js

say "4. Agents' evolution loop"
docker compose exec -T grok-bot node scripts/evolve.js

say "Launch result"
if [ "$AVRONE_HEALTHY" -eq 1 ]; then
  echo "SYSTEM LIVE — AVRONE http://127.0.0.1:8710 · Grok Bot http://localhost:3000 · EVOLVE.md in ./data"
else
  echo "GROK BOT LIVE — http://localhost:3000 · AVRONE integration is absent or degraded · EVOLVE.md in ./data"
fi
