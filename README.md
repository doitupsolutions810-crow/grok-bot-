# AVRONE Agent Network

A self-hosted, local-first agent platform with Docker-backed execution,
open-source LLMs (Ollama), MCP plugins, a personal terminal, a shared persistent
browser computer, and — new — the **Avrone agentic workflow**: plan → parallel
squad → lead merge, adversarial deep review waves, health-gated parallelism, and a
permanent replayable log of every run.

**No mocks.** On boot it pulls real images, real models, handshakes real MCP
servers, and runs live self-tests (`BOOT_STRICT`) before serving traffic.

## Quick start (any Docker host)

```bash
cp .env.example .env
docker compose up -d --build
# watch the live boot: images pulled, models pulled, MCP handshake, self-tests
docker compose logs -f grok-bot
```

> **First boot:** the API comes up only after the full boot chain finishes —
> including pulling the required models (~2 GB for `qwen2.5:3b` +
> `nomic-embed-text`). On a fresh host that can take 10–25 minutes; the log
> above shows live pull progress, and subsequent boots reuse the pulled models
> and come up in seconds.

Full profile adds Whisper STT, Piper TTS, and ComfyUI image generation:

```bash
docker compose --profile full up -d --build
```

Open `http://localhost:3000` — the web console (Chat · Team · Runs · Ledger · Approvals).

**Network security:** the host listener binds to `127.0.0.1` by default. Keep it local, or expose it only through a private VPN or authenticated HTTPS reverse proxy. The Docker socket proxy is on a dedicated internal network shared only with the control-plane service, not the browser or model sidecars.

To verify the stack without GitHub Actions, run `./verify.sh`. It waits up to 60 minutes by default for a true ready state, detects early crashes/restart loops, runs the real live suite, and writes the verdict to `data/VERIFY.md`. Use `VERIFY_BOOT_TIMEOUT_SECONDS=7200 ./verify.sh` on slower hosts. A skipped AVRONE check is reported as **partial**, not system-green.

## What's inside

| Subsystem | What it really does |
| --- | --- |
| **Boot** | Connects to the Docker daemon (socket or socket-proxy), pulls images + models, runs live self-tests, fails hard in `BOOT_STRICT=true` mode |
| **LLM** | Ollama via OpenAI-compat API, multi-model routing with a fallback chain (`MODEL_CHAIN`) |
| **Tools** | `terminal` (docker exec in a hardened sandbox, per-agent homes), `browser` (shared CDP browser with persistent logins), `web.fetch`, `rag.search` (embeddings), `x.search`/`x.post`, `imagegen` (ComfyUI), `vision` (LLaVA), MCP servers from config |
| **Trinity (Avrone)** | `squad` mode: PLAN → parallel real agents → LEAD merge with weak-lead retry; `deep` mode: adversarial review waves until corrections converge, with confidence scoring |
| **Governor (Avrone)** | Sensors (CPU load, mem, disk, thermal) ramp parallelism down before the host melts; never below 1 lane, advisory, sensor errors ignored |
| **Eternal CodeX (Avrone)** | One JSONL per run: plan, spawns, tool calls, merges, throttles, errors. Corrupt lines skipped on replay; `GET /api/runs` + click-to-replay in the console |
| **Team** | Named teammates (Researcher 🔎, Inbox Manager 📬, Bug Fixer 🐛) with jobs, tools, modes; chief-of-staff dispatch; `team.ask` / depth-limited `team.spawn` |
| **Auto Review** | Dangerous terminal calls pause the agent thread → human approves in the console → thread resumes exactly once |
| **Ledger** | Every tool call hash-chained (tamper-evident); run feedback stored and injected into future context |
| **Skills** | Record a browser workflow once → replayable `skill.<name>` tool; SKILL.md playbooks via `skill.list`/`skill.load` |

## API (under `/api`)

- `POST /chat` and `POST /chat/stream` — modes: `chat` · `think` · `deepsearch` · `squad` · `deep` (SSE progress notes stream as `{note}` lines)
- `GET /runs`, `GET /runs/:id` — CodeX run replay · `GET /governor` — health snapshot
- `GET/POST /agents`, `PATCH/DELETE /agents/:id` — teammate CRUD (hot-reloaded)
- `GET /approvals`, `POST /approvals/:id/decision` — Auto Review
- `GET /ledger`, `POST /feedback` — trace ledger + run feedback
- `POST /x/trigger` — webhook variant of the @mention poller
- Plus: `/tools/:name/invoke`, `/rag/*`, `/vision`, `/voice/*`, `/tasks`, `/images/:file`, `/docker/containers`, `/assets/register`, `/assets/:assetId` and `/assets/:assetId/content`


### Content-addressed multimodal assets

Generated images, Piper speech output, and files registered from the output workspace use the same private asset registry. References include a SHA-256 digest, media type, byte size, owner, sensitivity, and bounded provenance. Binary data stays in the output volume; the authenticated content route verifies the file signature and digest before serving it. Supported formats include PNG/JPEG/WebP/GIF, WAV/MP3/Ogg/FLAC/M4A, and MP4/MOV/WebM/MKV. Register an existing output file with `POST /api/assets/register` using `{kind, filename, subfolder?, jobId?, agentId?, sensitivity?, provenance?}`.

## Configuration

Everything is env-driven (see `.env.example`). Key knobs:

- `MODELS_REQUIRED` — models pulled on boot AND valid teammate models (CI uses `qwen2.5:3b,nomic-embed-text`)
- `GROK_MAX_PARALLEL` / `GROK_MIN_PARALLEL` / `GROK_WANT_PARALLEL` / `GROK_THERMAL_MAX_C` — Governor
- `GROK_SQUAD_N` / `GROK_SQUAD_STEPS` / `GROK_DEEP_ROUNDS` / `GROK_MAX_SPAWN_DEPTH` — Trinity
- `BOOT_STRICT=false` to boot degraded instead of failing

## Models: the free open-source route

Default model: **`qwen2.5:3b`** — chosen by a live, no-mock benchmark (`tools/model_bench.py`),
not by guesswork. The bench scores each model on exactly what the Avrone
orchestration needs, on a real Ollama server with the `shell` tool really executing:

| Stage | Points | What it proves |
| --- | --- | --- |
| JSON actions | 30 | a valid tool/final action every turn (Avrone worker protocol) |
| Tool use | 25 | really calls the tool instead of guessing (15) + correct computed value (10) |
| Squad | 35 | planner JSON (10) + both workers finish (10) + Lead merge non-weak (15) |
| Deep wave | 10 | recursive review: 2 reviewers + Deep Lead report with all sections |

Results (2 vCPU, no GPU — your host will be faster): **qwen2.5:3b scored 100/100**
(every turn valid, correct tool calls, full squad with merged answer). The bench
survives server drops mid-run (health-wait + retries), scores models in
isolation, and writes partial results incrementally.

Run it yourself (also runs in CI via the `model-bench` workflow, weekly or on
demand from the Actions tab):

```bash
python3 tools/model_bench.py --base http://127.0.0.1:11434 --protocol native
```

On a GPU host, upgrade in one env line (`LLM_MODEL=qwen3.5:9b`): the Qwen family
leads open-weight tool-calling benchmarks (BFCL v4 / TAU2-bench), so bigger Qwen
models only get better at orchestration.


### Evaluation-driven model order (opt-in)

The model benchmark writes a versioned `model-evaluation/1` record. It does **not** change production routing automatically. After reviewing a benchmark artifact, validate and manually promote it:

```bash
python3 tools/validate_model_eval.py --path bench_results.json
python3 tools/promote_model_eval.py --source bench_results.json
```

This writes `/app/data/model-evaluations/latest.json` by default (override with `DATA_DIR` or `--destination`). The normal router order remains unchanged unless the operator explicitly sets `MODEL_ROUTER_POLICY=benchmark-score`. In that mode only available Ollama models with a finite score from the matching suite/protocol and a recent evaluation move ahead in the fallback chain; unscored models remain as fallbacks. A preferred agent model still stays first. A missing, stale, malformed or incompatible record preserves the static chain.

## Full profile (the final product configuration)

The maximal profile — every subsystem on, one file:

```bash
cp .env.full .env
docker compose --profile full up -d --build
```

`.env.full` enables: vision (LLaVA `llava:7b`, auto-pulled on boot), the model
fallback chain (`MODEL_CHAIN`), deeper squads and recursive deep review waves,
Auto Review for sensitive actions, and X integration (fill your listener
bearer token). The `full` compose profile adds Whisper STT, Piper TTS, and
ComfyUI image generation sidecars. Boot self-tests (`BOOT_STRICT`) still gate
startup, and CI validates both the core and full compose configurations on
every push.

## Live tests

CI (GitHub Actions, real Docker runner) brings up the whole stack with
`qwen2.5:3b` and runs `tests/live.test.js` against real inference, docker exec,
and the browser — 8 live tests including a squad end-to-end run, CodeX replay,
governor snapshot, and ledger integrity.

```bash
docker compose exec grok-bot node tests/live.test.js
```

## The system bridge (AVRONE ↔ AVRONE Agent Network)

The two halves of the system conclude into one:

- **AVRONE Agent Network → AVRONE:** the `avrone.squad` tool lets any AVRONE Agent Network agent delegate a whole task to AVRONE's own squad (plan → parallel workers with real tools → lead merge; `mode: "deep"` adds adversarial review waves). Set `AVRONE_URL` (e.g. `http://host.docker.internal:8710`) and it's live; AVRONE answers through its plain `/api/chat`.

For a container-to-host connection, set `AVRONE_URL` to the daemon address reachable from the AVRONE Agent Network container and set `AVRONE_ADMIN_TOKEN` in AVRONE Agent Network's host-side `.env` to the same secret configured on the daemon. The bridge sends it as `X-Admin-Token`; do not put the secret in source control. The AVRONE daemon must listen on an interface reachable from the Docker host/container and be configured with `AVRONE_PUBLIC_ACCESS=admin` plus a strong `AVRONE_ADMIN_TOKEN`. Restrict that listener with host firewall/network policy to the trusted Docker host or private network; do not expose it with unauthenticated access or `AVRONE_PUBLIC_ACCESS=all`.
- **AVRONE → AVRONE Agent Network:** AVRONE agents already ship the `http_request` tool, so they call AVRONE Agent Network's API directly — e.g. `http_request POST http://localhost:3000/api/chat {"message": "...", "mode": "squad"}` — reaching this terminal, browser, team and ledger.
- **MCP, both ways:** `avrone-mcp` exposes AVRONE to any MCP client (`avrone_squad`, `avrone_chat`, `avrone_deep`, `avrone_tools`); AVRONE Agent Network handshakes MCP servers at boot from `config/agents.json`.

## The agents' evolution loop

The agents evolve through their own runs — the same sequential process that built the system:

1. **Observe** — every run lands in the Eternal CodeX JSONL; user feedback (`POST /api/feedback`) is injected into future context.
2. **Conclude** — `scripts/evolve.js` scans the run logs (corrupt lines skipped), counts tool use and errors, lists recorded skills, and writes `data/EVOLVE.md` with proposed next evolutions: `docker compose exec grok-bot node scripts/evolve.js` (CI runs it right after the live tests).
3. **Evolve** — recorded skills become replayable tools; AVRONE's test-gated self-evolution (`AVRONE_SELF_EVOLVE=allow` in its `deploy/full.env`) proposes code edits that land only if the full test suite passes.
4. **Re-benchmark** — `tools/model_bench.py` re-validates the model default after any model or stack change, so the system never silently degrades.

## Launch locally (the sequential process)

`./launch.sh` runs the same sequence used to build the system, in order:
preflight → models → AVRONE (offline suite, doctor, launch) → AVRONE Agent Network (full
profile, boot self-tests) → live tests → the evolution report. Both consoles
end up live: AVRONE on `:8710`, AVRONE Agent Network on `:3000`, with `EVOLVE.md` in
`./data`.

### Verify without CI

GitHub Actions is not required to prove the boot. The repository's billing/runner
availability does not sit in the local execution path: `./verify.sh` checks Docker
and Compose, validates both Compose profiles, builds and starts the full profile,
waits for `/api/status` to report `ready:true`, runs all live agent tests, then
writes the evolution report and final verdict to `data/VERIFY.md`.

The verifier's default boot budget is 60 minutes because `.env.full` can enable
LLaVA in addition to the chat and embedding models. It fails early if Docker is
unavailable, the Compose configuration/build fails, the container exits, a restart
loop appears, or the API reports degraded self-tests. It prints container state
and logs on boot failure. Override the wait budget with
`VERIFY_BOOT_TIMEOUT_SECONDS=7200 ./verify.sh` on slow hosts.

- `SYSTEM GREEN`: boot self-tests and live tests passed, EVOLVE.md was written, and the adjacent AVRONE offline suite passed.
- `GROK BOT CORE VERIFIED / INTEGRATION PARTIAL`: all required AVRONE Agent Network checks passed, but the AVRONE repo or Python was absent.
- To make AVRONE mandatory, run `VERIFY_REQUIRE_AVRONE=true AVRONE_DIR=../Avrone ./verify.sh`.
- `./launch.sh` starts AVRONE first when present and health-checks its API; it reuses the same bounded boot gate for AVRONE Agent Network. If AVRONE cannot be reached, it does not falsely claim the bridge is live. Set `LAUNCH_REQUIRE_AVRONE=true` to stop the launch when the combined bridge cannot be verified.

Boot is race-hardened: images already on the host are not re-pulled, required
models must become visible in Ollama before self-tests, and the verifier's
longer wait is sized for several sequential model pulls. The scripts do not
pretend to run Docker when the current machine lacks a Docker daemon: on such a
machine they fail at preflight with a diagnostic.

## Credit

The orchestration core is a port of [Avrone](https://github.com/doitupsolutions810-crow/Avrone)
(Python) into this Node.js runtime — trinity.py → `src/agents/trinity.js`,
governor.py → `src/agents/governor.js`, codex.py → `src/agents/codex.js`.

## Product identity and compatibility

The product identity is **AVRONE Agent Network**. References to external model APIs or protocols are factual integration identifiers only; they do not imply affiliation or endorsement. The orchestration method is described as **Parallel Specialist Synthesis** and uses original AVRONE terminology and interface design.

For backward compatibility, this release retains the existing Docker Compose service/container key `grok-bot`, the `GROK_*` environment-variable prefix, and legacy `grok-*` agent IDs. These are internal deployment/configuration identifiers, not the product name. They must not be renamed until a versioned migration supports old and new names, preserves agent profiles and data volumes, and has been tested against existing installations. The historical external account setting `X_ACCOUNT` is operator-owned and is not changed by product rebranding.
