// The concluding system bridge: AVRONE Agent Network agents delegate whole tasks to the
// AVRONE system. AVRONE runs its own squad (plan → parallel workers with real
// tools → lead merge; mode "deep" adds adversarial review waves) and returns
// one merged answer. No new code on the AVRONE side — this calls its plain
// /api/chat. Enable by pointing AVRONE_URL at the AVRONE server.
const AVRONE_URL = (process.env.AVRONE_URL || "").replace(/\/+$/, "");

export const avroneTool = {
  name: "avrone.squad",
  description:
    "Delegate a whole task to the AVRONE system — an independent agent squad " +
    "(plan, parallel workers with real tools, lead merge; deep mode adds " +
    "adversarial review waves). Use for heavy research or multi-step work that " +
    "benefits from a second team; returns their merged answer.",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "The complete, self-contained task for AVRONE's squad" },
      mode: { type: "string", enum: ["squad", "deep"], description: "squad (default) or deep (adds adversarial review waves)" }
    },
    required: ["prompt"]
  },
  async run(args = {}) {
    const prompt = String(args.prompt || "").trim();
    if (!prompt) return { error: "prompt required" };
    if (!AVRONE_URL) {
      return { error: "AVRONE_URL not set — point it at the AVRONE server " +
        "(e.g. http://host.docker.internal:8710) to enable the system bridge" };
    }
    const mode = args.mode === "deep" ? "deep" : "squad";
    try {
      const headers = { "Content-Type": "application/json" };
      // AVRONE requires X-Admin-Token for callers outside its loopback interface.
      // Read at call time so secret rotation does not require a module reload.
      const adminToken = String(process.env.AVRONE_ADMIN_TOKEN || "").trim();
      if (adminToken) headers["X-Admin-Token"] = adminToken;
      let base;
      try {
        base = new URL(AVRONE_URL);
      } catch {
        return { error: "AVRONE_URL must be a valid HTTP(S) URL" };
      }
      if (!["http:", "https:"].includes(base.protocol) ||
          base.username || base.password || base.search || base.hash) {
        return { error: "AVRONE_URL must not contain credentials, a query, or a fragment" };
      }
      const res = await fetch(`${AVRONE_URL}/api/chat`, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify({ message: prompt.slice(0, 50_000), mode }),
        signal: AbortSignal.timeout(Number(process.env.AVRONE_TIMEOUT_MS) || 15 * 60_000)
      });
      if (!res.ok) return { error: `AVRONE ${mode} failed: HTTP ${res.status}` };
      const out = await res.json().catch(() => null);
      if (!out || typeof out !== "object" || Array.isArray(out)) {
        return { error: `AVRONE ${mode} returned a non-JSON body` };
      }
      if (typeof out.run_id !== "string" || !out.run_id.trim() ||
          typeof out.answer !== "string" || !out.answer.trim()) {
        return { error: `AVRONE ${mode} returned an invalid response contract` };
      }
      return { ok: true, mode, runId: out.run_id.trim(), answer: out.answer };
    } catch (e) {
      return { error: `AVRONE unreachable: ${e.message}` };
    }
  }
};
