import test from "node:test";
import assert from "node:assert/strict";
import { modelOrder } from "../src/llm/router.js";

test("configured primary model is attempted before fallback models", () => {
  const expected = process.env.MODEL_CHAIN
    ? process.env.MODEL_CHAIN.split(",").map(value => value.trim()).filter(Boolean)
    : [process.env.LLM_MODEL || "llama3.1:8b", "llama3.2:3b", "llama3.2:1b"];

  assert.deepEqual(modelOrder(), expected);
  assert.equal(modelOrder()[0], expected[0]);
});
