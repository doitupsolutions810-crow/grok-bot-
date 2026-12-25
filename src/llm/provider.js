import OpenAI from "openai";

export function makeLLM() {
  const provider = process.env.LLM_PROVIDER || "ollama";
  if (provider === "ollama") {
    return {
      baseURL: `${process.env.OLLAMA_URL || "http://ollama:11434"}/v1`,
      model: process.env.LLM_MODEL || "llama3.1:8b",
      apiKey: "ollama"
    };
  }
  return {
    baseURL: process.env.OPENAI_COMPAT_URL,
    model: process.env.LLM_MODEL,
    apiKey: process.env.LLM_API_KEY || "none"
  };
}

export class LLM {
  constructor({ client = null } = {}) {
    const cfg = makeLLM();
    this.client = client || new OpenAI({ baseURL: cfg.baseURL, apiKey: cfg.apiKey });
    this.model = cfg.model;
  }

  async chat(messages, { tools = [], temperature = 0.4, maxTokens, timeoutMs, maxRetries } = {}) {
    const params = {
      model: this.model,
      messages,
      temperature,
      stream: false
    };
    if (Number.isFinite(maxTokens) && maxTokens > 0) params.max_tokens = Math.floor(maxTokens);
    if (tools.length) params.tools = tools.map(t => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }
    }));
    const requestOptions = {};
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) requestOptions.timeout = Math.floor(timeoutMs);
    if (Number.isInteger(maxRetries) && maxRetries >= 0) requestOptions.maxRetries = maxRetries;
    const res = await this.client.chat.completions.create(
      params,
      Object.keys(requestOptions).length ? requestOptions : undefined
    );
    return res.choices[0].message;
  }
}
