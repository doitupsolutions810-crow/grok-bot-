import test from "node:test";
import assert from "node:assert/strict";
import { ragEmbeddingTimeoutMs } from "../../src/rag/timeout.js";
import { warmEmbedding } from "../../src/boot/preinstall.js";

test("RAG embedding timeout defaults to a bounded cold-start window", () => {
  assert.equal(ragEmbeddingTimeoutMs(""), 180_000);
  assert.equal(ragEmbeddingTimeoutMs(undefined), 180_000);
  assert.equal(ragEmbeddingTimeoutMs("120000"), 120_000);
  assert.equal(ragEmbeddingTimeoutMs("900000"), 300_000);
  assert.equal(ragEmbeddingTimeoutMs("NaN"), 180_000);
  assert.equal(ragEmbeddingTimeoutMs("999"), 180_000);
});

test("warmEmbedding performs a real embedding request and reports vector dimensions", async () => {
  let calledUrl = "";
  let calledOptions;
  const logs = [];
  const dimensions = await warmEmbedding(
    "http://ollama:11434",
    "nomic-embed-text",
    message => logs.push(message),
    async (url, options) => {
      calledUrl = String(url);
      calledOptions = options;
      return new Response(JSON.stringify({ embedding: [0.1, 0.2, 0.3, 0.4] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );

  assert.equal(calledUrl, "http://ollama:11434/api/embeddings");
  assert.deepEqual(JSON.parse(calledOptions.body), {
    model: "nomic-embed-text",
    prompt: "AVRONE Agent Network startup embedding readiness check.",
  });
  assert.ok(calledOptions.signal instanceof AbortSignal);
  assert.equal(dimensions, 4);
  assert.match(logs.join("\n"), /4 dimensions/);
});

test("warmEmbedding fails closed when the model returns no usable vector", async () => {
  await assert.rejects(
    warmEmbedding(
      "http://ollama:11434",
      "nomic-embed-text",
      () => {},
      async () => new Response(JSON.stringify({ embedding: [] }), { status: 200 }),
    ),
    /did not become ready/,
  );
  await assert.rejects(
    warmEmbedding(
      "http://ollama:11434",
      "nomic-embed-text",
      () => {},
      async () => new Response(JSON.stringify({ error: "model missing" }), { status: 404 }),
    ),
    /model missing/,
  );
});
