import test from "node:test";
import assert from "node:assert/strict";
import { LLM } from "../../src/llm/provider.js";
import { runLLMProbe } from "../../src/boot/selftest.js";

test("LLM.chat forwards optional token, timeout, and retry bounds to the provider", async () => {
  let captured;
  const fakeClient = {
    chat: {
      completions: {
        async create(params, options) {
          captured = { params, options };
          return { choices: [{ message: { role: "assistant", content: "online" } }] };
        },
      },
    },
  };
  const llm = new LLM({ client: fakeClient });
  const response = await llm.chat(
    [{ role: "user", content: "Reply with the single word: online" }],
    { temperature: 0, maxTokens: 8, timeoutMs: 45_000, maxRetries: 0 },
  );

  assert.equal(response.content, "online");
  assert.equal(captured.params.max_tokens, 8);
  assert.equal(captured.params.temperature, 0);
  assert.equal(captured.options.timeout, 45_000);
  assert.equal(captured.options.maxRetries, 0);
});

test("boot LLM probe uses a small output budget, finite deadline, and no retries", async () => {
  let called;
  const detail = await runLLMProbe({
    model: "test-model",
    async chat(messages, options) {
      called = { messages, options };
      return { content: "online" };
    },
  });

  assert.match(detail, /test-model/);
  assert.equal(called.messages[0].content, "Reply with the single word: online");
  assert.equal(called.options.maxTokens, 8);
  assert.equal(called.options.timeoutMs, 45_000);
  assert.equal(called.options.maxRetries, 0);
});

test("boot LLM probe still fails when the model does not answer the readiness word", async () => {
  await assert.rejects(
    runLLMProbe({
      model: "test-model",
      async chat() { return { content: "ready for another task" }; },
    }),
    /unexpected reply/,
  );
});
