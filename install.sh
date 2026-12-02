#!/usr/bin/env bash
set -euo pipefail
command -v docker >/dev/null || { echo "Docker required"; exit 1; }
bash scripts/prepare-volumes.sh
docker compose --profile full up -d --build
echo "Boot self-test:"; docker logs -f grok-bot
