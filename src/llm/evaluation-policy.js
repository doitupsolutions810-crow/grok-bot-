import fs from "node:fs";
import path from "node:path";
import { dataDir } from "../paths.js";

const EVALUATION_VERSION = "model-evaluation/1";
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function rankModelsByEvaluation(models, evaluation, {
  provider = "ollama",
  protocol = "native",
  now = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
} = {}) {
  const original = Array.isArray(models) ? [...models] : [];
  if (!evaluation || typeof evaluation !== "object" ||
      evaluation.evaluation_version !== EVALUATION_VERSION ||
      evaluation.suite !== "avrone-agent-orchestration" ||
      evaluation.protocol !== protocol ||
      !Array.isArray(evaluation.models) || evaluation.models.length > 100) return original;

  const created = Date.parse(evaluation.created_at);
  if (!Number.isFinite(created) || created > now + 5 * 60_000 ||
      now - created > maxAgeMs || maxAgeMs < 0) return original;

  const scores = new Map();
  for (const row of evaluation.models) {
    if (!row || typeof row.model !== "string" || !row.model.trim() ||
        row.available !== true || row.provider !== provider ||
        typeof row.score !== "number" || !Number.isFinite(row.score) ||
        row.score < 0 || row.score > 100) continue;
    // Keep the first validated result for a model; a duplicate later row cannot
    // silently replace a scored result in a promoted evaluation.
    if (!scores.has(row.model)) scores.set(row.model, row.score);
  }
  return original
    .map((model, index) => ({ model, index, score: scores.get(model) }))
    .sort((a, b) => {
      const aKnown = Number.isFinite(a.score), bKnown = Number.isFinite(b.score);
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      if (aKnown && bKnown && a.score !== b.score) return b.score - a.score;
      return a.index - b.index;
    })
    .map(entry => entry.model);
}

export function loadEvaluationRankedModels(models, {
  env = process.env,
  now = Date.now(),
} = {}) {
  if (env.MODEL_ROUTER_POLICY !== "benchmark-score") return [...models];
  const location = env.MODEL_EVALUATION_PATH ||
    path.join(dataDir(), "model-evaluations", "latest.json");
  try {
    const evaluation = JSON.parse(fs.readFileSync(location, "utf8"));
    return rankModelsByEvaluation(models, evaluation, {
      provider: env.LLM_PROVIDER || "ollama",
      protocol: env.MODEL_EVALUATION_PROTOCOL || "native",
      now,
      maxAgeMs: Number(env.MODEL_EVALUATION_MAX_AGE_MS) > 0
        ? Number(env.MODEL_EVALUATION_MAX_AGE_MS)
        : DEFAULT_MAX_AGE_MS,
    });
  } catch {
    return [...models];
  }
}
