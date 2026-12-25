const DEFAULT_RAG_EMBED_TIMEOUT_MS = 180_000;
const MAX_RAG_EMBED_TIMEOUT_MS = 300_000;

export function ragEmbeddingTimeoutMs(raw = process.env.RAG_EMBED_TIMEOUT_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_RAG_EMBED_TIMEOUT_MS;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1_000) {
    return DEFAULT_RAG_EMBED_TIMEOUT_MS;
  }
  return Math.min(MAX_RAG_EMBED_TIMEOUT_MS, Math.floor(value));
}
