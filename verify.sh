#!/bin/sh
# Local, GitHub-independent verification for the self-hosted Grok Bot stack.
# .env.full enables vision; first boot may pull several GB, so the default boot
# gate is 60 minutes. Increase VERIFY_BOOT_TIMEOUT_SECONDS for slow hosts.
set -u

REPORT="data/VERIFY.md"
AVRONE_DIR="${AVRONE_DIR:-../avrone-daemon}"
VERIFY_REQUIRE_AVRONE="${VERIFY_REQUIRE_AVRONE:-false}"
FAILED=0
SKIPPED=0
mkdir -p data

{
  echo "# Verify — $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo ""
  echo "Local verification; no GitHub Actions runner is required."
  echo ""
  echo "- Boot timeout: ${VERIFY_BOOT_TIMEOUT_SECONDS:-3600}s"
  echo "- Require adjacent AVRONE repository: $VERIFY_REQUIRE_AVRONE"
  echo ""
} > "$REPORT"

step() {
  _name="$1"; shift
  printf '\n=== %s ===\n' "$_name"
  if "$@"; then
    echo "- PASS $_name" >> "$REPORT"
    echo "PASS: $_name"
    return 0
  fi
  echo "- FAIL $_name" >> "$REPORT"
  echo "FAIL: $_name"
  FAILED=1
  return 1
}

skip_step() {
  _name="$1"; _detail="$2"
  SKIPPED=$((SKIPPED + 1))
  echo "- SKIP $_name — $_detail" >> "$REPORT"
  echo "SKIP: $_name — $_detail"
}

require_avrone_failure() {
  _reason="$1"
  echo "- FAIL AVRONE integration — $_reason" >> "$REPORT"
  echo "FAIL: AVRONE integration — $_reason"
  FAILED=1
}

# Preserve an operator config; on a fresh checkout use the documented full preset.
if [ ! -f .env ]; then
  step "select default full configuration" cp .env.full .env || true
fi

# Gate expensive operations on cheap prerequisites so a missing Docker daemon or
# invalid Compose file fails immediately instead of wasting a 60-minute wait.
# Cheapest gate first: the offline edge-case suite needs only Node 22 + npm.
if command -v npm >/dev/null 2>&1; then
  step "offline edge-case suite (npm test)" sh -c 'npm install --no-audit --no-fund >/dev/null && npm test' || true
else
  skip_step "offline edge-case suite" "npm not installed on this host (it also runs inside the container below)"
fi
if [ "$FAILED" -eq 0 ]; then
  step "Docker CLI, Compose v2, and daemon access" sh -c 'command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && docker info >/dev/null 2>&1' || true
fi

if [ "$FAILED" -eq 0 ]; then
  step "prepare persistent bind mounts and private bridge network" bash scripts/prepare-volumes.sh || true
fi
if [ "$FAILED" -eq 0 ] && [ -d "$AVRONE_DIR" ]; then
  step "configure scoped Grok-to-Avrone bridge" bash scripts/setup-avrone-bridge.sh "$AVRONE_DIR" || true
  if [ "$FAILED" -eq 0 ]; then
    step "Avrone Compose configuration" sh -c 'cd "$AVRONE_DIR" && docker compose config --quiet' || true
  fi
  if [ "$FAILED" -eq 0 ]; then
    step "start canonical Avrone Daemon service" sh -c 'cd "$AVRONE_DIR" && docker compose up -d --build' || true
  fi
  if [ "$FAILED" -eq 0 ]; then
    step "Avrone API readiness on host loopback" sh -c '
      i=0
      while [ "$i" -lt "${VERIFY_AVRONE_TIMEOUT_SECONDS:-300}" ]; do
        curl --connect-timeout 2 --max-time 4 -fsS http://127.0.0.1:8710/api/status >/dev/null && exit 0
        i=$((i + 5)); sleep 5
      done
      exit 1
    ' || true
  fi
elif [ "$FAILED" -eq 0 ] && { [ "$VERIFY_REQUIRE_AVRONE" = "true" ] || [ "$VERIFY_REQUIRE_AVRONE" = "1" ]; }; then
  require_avrone_failure "repository not found at AVRONE_DIR=$AVRONE_DIR"
fi
if [ "$FAILED" -eq 0 ]; then
  step "compose config check (core + full profile)" sh -c 'docker compose config --quiet && docker compose --profile full config --quiet' || true
fi
if [ "$FAILED" -eq 0 ]; then
  step "boot the full stack (build + up, strict self-test gate)" docker compose --profile full up -d --build || true
fi

if [ "$FAILED" -eq 0 ] && [ -d "$AVRONE_DIR" ]; then
  step "Avrone service reachable from Grok over internal Docker network" docker compose exec -T grok-bot node -e 'fetch(process.env.AVRONE_URL + "/api/status", { signal: AbortSignal.timeout(5000) }).then(async r => { if (!r.ok) process.exit(1); const j = await r.json(); if (!j || typeof j !== "object") process.exit(1); console.log("Avrone reachable over private service network"); }).catch(e => { console.error(e.message); process.exit(1); })' || true
fi
if [ "$FAILED" -eq 0 ]; then
  step "boot self-test gate (ready:true; bounded restart detection)" ./scripts/wait-boot.sh "${VERIFY_BOOT_TIMEOUT_SECONDS:-3600}" || true
else
  skip_step "boot self-test gate" "a prerequisite or Compose startup step failed"
fi
if [ "$FAILED" -eq 0 ]; then
  step "offline edge-case suite inside the container" docker compose exec -T -e DATA_DIR=/tmp/grokbot-unit grok-bot node --test tests/unit/edge.test.mjs || true
  step "live agent tests (real inference, Docker terminal, browser, squad)" docker compose exec -T grok-bot node tests/live.test.js || true
else
  skip_step "live agent tests" "the boot gate did not pass"
fi
if [ "$FAILED" -eq 0 ]; then
  step "agents' evolution loop (EVOLVE.md)" docker compose exec -T grok-bot node scripts/evolve.js || true
else
  skip_step "agents' evolution loop" "a required prior gate did not pass"
fi

# AVRONE's suite is independent diagnostics. A missing adjacent repo is an
# explicit partial result by default; set VERIFY_REQUIRE_AVRONE=true for the
# combined system release gate.
if [ -d "$AVRONE_DIR" ]; then
  if command -v python3 >/dev/null 2>&1; then
    step "AVRONE offline suite (isolated venv)" env AVRONE_DIR="$AVRONE_DIR" sh -c 'cd "$AVRONE_DIR" && { [ -x .venv/bin/python ] || python3 -m venv .venv; } && .venv/bin/python -m pip install -q -e ".[dev]" && .venv/bin/python -m pytest -q' || true
  elif [ "$VERIFY_REQUIRE_AVRONE" = "true" ] || [ "$VERIFY_REQUIRE_AVRONE" = "1" ]; then
    require_avrone_failure "python3 is not installed"
  else
    skip_step "AVRONE offline suite" "python3 not found"
  fi
elif [ "$VERIFY_REQUIRE_AVRONE" = "true" ] || [ "$VERIFY_REQUIRE_AVRONE" = "1" ]; then
  require_avrone_failure "repository not found at AVRONE_DIR=$AVRONE_DIR"
else
  skip_step "AVRONE offline suite" "repository not found at AVRONE_DIR=$AVRONE_DIR; set VERIFY_REQUIRE_AVRONE=true for a combined-system gate"
fi

{
  echo ""
  echo "## Verdict"
  echo ""
  if [ "$FAILED" -ne 0 ]; then
    echo "**FAILURES DETECTED** — the candidate is not verified. See the FAIL lines and boot logs above."
  elif [ "$SKIPPED" -ne 0 ]; then
    echo "**GROK BOT CORE VERIFIED / INTEGRATION PARTIAL** — core checks passed, but optional integration checks were skipped."
  else
    echo "**SYSTEM GREEN** — booted, strict self-tests passed, live tests passed, evolution report written, and AVRONE's offline suite passed. $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  fi
} >> "$REPORT"

echo ""
cat "$REPORT"
echo ""
[ "$FAILED" -eq 0 ]
