import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rankModelsByEvaluation, loadEvaluationRankedModels } from "../../src/llm/evaluation-policy.js";

function evaluation(overrides = {}) {
  return {
    evaluation_version: "model-evaluation/1",
    evaluation_id: "123e4567-e89b-42d3-a456-426614174000",
    created_at: new Date().toISOString(),
    suite: "avrone-agent-orchestration",
    protocol: "native",
    runtime: "ollama",
    models: [
      { model: "small:3b", provider: "ollama", available: true, score: 72 },
      { model: "large:14b", provider: "ollama", available: true, score: 93 },
      { model: "missing:1b", provider: "ollama", available: false, score: 100 },
      { model: "other-provider:7b", provider: "openai", available: true, score: 99 },
      { model: "unknown-score:7b", provider: "ollama", available: true, score: null },
    ],
    ...overrides,
  };
}

test("evaluation ranking puts tested available models first and preserves unscored fallback order", () => {
  const input = ["small:3b", "missing:1b", "fallback:8b", "large:14b", "unknown-score:7b"];
  const ranked = rankModelsByEvaluation(input, evaluation());
  assert.deepEqual(ranked, ["large:14b", "small:3b", "missing:1b", "fallback:8b", "unknown-score:7b"]);
});

test("evaluation ranking rejects a different provider or protocol", () => {
  const input = ["small:3b", "large:14b"];
  assert.deepEqual(rankModelsByEvaluation(input, evaluation(), { provider: "openai" }), input);
  assert.deepEqual(rankModelsByEvaluation(input, evaluation(), { protocol: "json" }), input);
});

test("evaluation ranking rejects stale, future-dated and malformed records", () => {
  const input = ["small:3b", "large:14b"];
  const now = Date.now();
  assert.deepEqual(rankModelsByEvaluation(input, evaluation({
    created_at: new Date(now - 60_000).toISOString(),
  }), { now, maxAgeMs: 1 }), input);
  assert.deepEqual(rankModelsByEvaluation(input, evaluation({
    created_at: new Date(now + 10 * 60_000).toISOString(),
  }), { now }), input);
  assert.deepEqual(rankModelsByEvaluation(input, { evaluation_version: "v2" }), input);
});

test("evaluation ranking ignores NaN, boolean and out-of-range scores", () => {
  const input = ["a:1b", "b:2b", "c:3b"];
  const ranked = rankModelsByEvaluation(input, evaluation({
    models: [
      { model: "a:1b", provider: "ollama", available: true, score: NaN },
      { model: "b:2b", provider: "ollama", available: true, score: true },
      { model: "c:3b", provider: "ollama", available: true, score: 101 },
    ],
  }));
  assert.deepEqual(ranked, input);
});

test("router policy is disabled by default and only reads an explicit promoted file when enabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-eval-policy-"));
  try {
    const file = path.join(dir, "latest.json");
    fs.writeFileSync(file, JSON.stringify(evaluation()));
    const input = ["small:3b", "large:14b"];
    assert.deepEqual(loadEvaluationRankedModels(input, {
      env: { MODEL_ROUTER_POLICY: "off", MODEL_EVALUATION_PATH: file },
    }), input);
    assert.deepEqual(loadEvaluationRankedModels(input, {
      env: {
        MODEL_ROUTER_POLICY: "benchmark-score",
        MODEL_EVALUATION_PATH: file,
        LLM_PROVIDER: "ollama",
        MODEL_EVALUATION_PROTOCOL: "native",
      },
    }), ["large:14b", "small:3b"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing or invalid promoted evaluation preserves the static model order", () => {
  const input = ["small:3b", "large:14b"];
  assert.deepEqual(loadEvaluationRankedModels(input, {
    env: { MODEL_ROUTER_POLICY: "benchmark-score", MODEL_EVALUATION_PATH: "/missing/evaluation.json" },
  }), input);
});
