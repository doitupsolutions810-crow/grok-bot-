import { hasModel } from "./models.js";
import Docker from "dockerode";
import { ragEmbeddingTimeoutMs } from "../rag/timeout.js";

const REQUIRED_IMAGES = [
  "ollama/ollama:latest",
  "mcr.microsoft.com/playwright:v1.64.1-jammy",
  "ubuntu:24.04"
];
// Env-driven model set: MODELS_REQUIRED drives both preinstall and teammate
// validation, so CI (qwen2.5:3b) and prod (your GPU models) diverge cleanly.
const EMBED_MODEL = process.env.EMBED_MODEL || "nomic-embed-text";
const REQUIRED_MODELS = (process.env.MODELS_REQUIRED || `${process.env.LLM_MODEL || "llama3.1:8b"},nomic-embed-text`)
  .split(",").map(s => s.trim()).filter(Boolean);
if (!REQUIRED_MODELS.includes(EMBED_MODEL)) REQUIRED_MODELS.push(EMBED_MODEL);
if (process.env.ENABLE_VISION === "true") REQUIRED_MODELS.push("llava:7b");

// A slow first model pull (qwen2.5:3b is ~1.9 GB) must not race the LLM
// self-test — the boot waits until Ollama genuinely lists every model.
const MODEL_PULL_TIMEOUT_MS = 15 * 60_000;

// ComfyUI is an optional sidecar (the default Compose profile does not start
// it). Waiting on the generic 120s sidecar default when it is intentionally
// absent delays strict application startup by two minutes. Operators using
// the full profile can extend this with COMFYUI_READY_TIMEOUT_MS.
export function comfyUiProbeTimeout(dockerAvailable, raw = process.env.COMFYUI_READY_TIMEOUT_MS) {
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(parsed, 180_000);
    }
  }
  return dockerAvailable ? 10_000 : 4_000;
}

export async function warmEmbedding(ollama, model = process.env.EMBED_MODEL || "nomic-embed-text", log = console.log, fetchImpl = fetch) {
  const response = await fetchImpl(`${ollama}/api/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, prompt: "AVRONE Agent Network startup embedding readiness check." }),
    signal: AbortSignal.timeout(ragEmbeddingTimeoutMs())
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(payload.embedding) || payload.embedding.length === 0) {
    throw new Error(`embedding model ${model} did not become ready: ${payload.error || `HTTP ${response.status}`}`);
  }
  log(`[boot] embedding model ready: ${model} (${payload.embedding.length} dimensions)`);
  return payload.embedding.length;
}

export async function preinstall(docker, { log = console.log } = {}) {
  // 1. Pull required images — SKIP any image already present locally, so a
  //    flaky registry round-trip can never block a boot that has what it needs.
  if (docker) for (const image of REQUIRED_IMAGES) {
    await pullImage(docker, image, log);
  }

  // 2. Pull required models and WAIT until each is listed in /api/tags.
  const ollama = process.env.OLLAMA_URL || "http://ollama:11434";
  for (const model of REQUIRED_MODELS) {
    await pullModel(ollama, model, log);
  }

  // 3. Wait for every sidecar to be genuinely reachable — the shared browser
  //    needs its Chromium up before the browser self-test runs, or the boot
  //    would race a cold container.
  await waitForHttp(`${ollama}/api/tags`, log, "ollama");
  // Model presence is not readiness: on a cold CPU-only start, the embedding
  // runner can take longer than the HTTP health probe to load its weights.
  // Warm it with a real vector before strict subsystem self-tests begin.
  await warmEmbedding(ollama, EMBED_MODEL, log);
  await waitForHttp(browserProbe(), log, "browser", docker ? {} : { optional: true, timeout: 6_000 });
  await waitForHttp(
    process.env.COMFYUI_URL || "http://comfyui:8188",
    log, "comfyui",
    { optional: true, timeout: comfyUiProbeTimeout(Boolean(docker)) }
  );
  return true;
}

// The CDP server answers plain HTTP GET /json/version on the same port as
// the websocket (BROWSER_WS), which makes it a perfect readiness probe.
function browserProbe() {
  const ws = process.env.BROWSER_WS || "ws://browser:3000";
  return `${ws.replace(/^ws/, "http").replace(/\/+$/, "")}/json/version`;
}

function pullImage(docker, image, log) {
  return docker.getImage(image).inspect()
    .then(() => { log(`[boot] image present: ${image}`); return true; })
    .catch(() => new Promise((resolve, reject) => {
      docker.pull(image, (err, stream) => {
        if (err) return reject(err);
        docker.modem.followProgress(stream, err2 => {
          log(`[boot] image ready: ${image}`);
          err2 ? reject(err2) : resolve(true);
        });
      });
    }));
}

async function modelPresent(ollama, model) {
  const tags = await fetch(`${ollama}/api/tags`).then(r => r.json()).catch(() => ({ models: [] }));
  return hasModel(tags, model);
}

async function pullModel(ollama, model, log) {
  if (await modelPresent(ollama, model)) { log(`[boot] model present: ${model}`); return true; }
  log(`[boot] pulling model ${model}...`);
  // the poll below is the source of truth, but a pull Ollama rejected outright is logged
  await fetch(`${ollama}/api/pull`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false })
  }).then(async r => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) log(`[boot] pull ${model} reported: ${j.error || `HTTP ${r.status}`}`);
  }).catch(e => log(`[boot] pull ${model} request failed: ${e.message}`));
  const deadline = Date.now() + MODEL_PULL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await modelPresent(ollama, model)) { log(`[boot] model ready: ${model}`); return true; }
    await new Promise(r => setTimeout(r, 3000));
  }
  throw new Error(`model ${model} did not become ready within ${MODEL_PULL_TIMEOUT_MS / 60000} min — check ollama storage or network`);
}

async function waitForHttp(url, log, name, { timeout = 120_000, optional = false } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const r = await fetch(url);
      if (r.ok || r.status < 500) { log(`[boot] ${name} reachable`); return true; }
    } catch {}
    await new Promise(r => setTimeout(r, 2000));
  }
  if (optional) { log(`[boot] ${name} not reachable — feature degraded, continuing`); return false; }
  throw new Error(`${name} did not become reachable at ${url}`);
}
