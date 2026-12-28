// self.api: an agent's way to test this AVRONE Agent Network HTTP API.
// Seen live (CI 50590446129): agents tried to edge-test /chat with web.fetch and node.mcp, and the /api token
// check refused them ("The authentication attempt to the /chat endpoint failed due to a server requirement.").
// This tool calls 127.0.0.1 with the token added server-side. The token never reaches the agent.
//   GET, HEAD, OPTIONS: any /api path (they only read).
//   POST: only the read-like routes in SELF_API_POST (default /rag/search).
//   Any other method or POST path is sent only as a probe, when OPTIONS says the path does not serve that
//   method, so the expected answer is 405. A probe never reaches a handler that changes state.
// /chat, /council and the harness approve route can never be reached with an acting method this way.
const READ = new Set(["GET", "HEAD", "OPTIONS"]);
const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
const MAX_OUT = 4000;

export function selfApiPathError(path) {
  const p = String(path ?? "");
  if (!p.startsWith("/")) return "path must start with / (for example /tools or /agents)";
  if (p.length > 300) return "path is longer than 300 characters";
  if (/^\/\/|\\|\.\.|[\s#]|^\/[a-z]+:/i.test(p)) return "path must be a plain /api path with no .., //, spaces or scheme";
  return null;
}

const strip = p => p.replace(/^\/api(?=\/|$)/, "") || "/";
const postAllowed = () => String(process.env.SELF_API_POST || "/rag/search").split(",").map(s => s.trim()).filter(Boolean);

export function selfApiTool({ base, token, fetchImpl = (...a) => fetch(...a) } = {}) {
  const url = p => `${typeof base === "function" ? base() : base}${p}`;
  const send = (method, p, body) => {
    const headers = { accept: "application/json" };
    const t = typeof token === "function" ? token() : token;
    if (t) headers.authorization = `Bearer ${t}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetchImpl(url(p), { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.SELF_API_TIMEOUT_MS) || 15_000) });
  };
  return {
    name: "self.api",
    description: "Call this AVRONE Agent Network HTTP API (/api/...) to test it. The token is added for you. " +
      "GET, HEAD and OPTIONS work on any path; POST only on " + postAllowed().join(", ") + ". " +
      "Other methods are sent only where the path does not serve them, to check the 405 answer. " +
      "Returns the status, the Allow header and the body.",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", enum: METHODS, description: "HTTP method (default GET)" },
        path: { type: "string", description: "API path, for example /tools, /agents or /tools/terminal/invoke" },
        body: { type: "object", description: "JSON body (POST only)" },
      },
      required: ["path"],
    },
    async run(args = {}) {
      const method = String(args.method || "GET").toUpperCase();
      if (!METHODS.includes(method)) return { error: `method must be one of ${METHODS.join(", ")}` };
      const bad = selfApiPathError(args.path);
      if (bad) return { error: bad };
      const p = strip(String(args.path));
      const route = p.split("?")[0];
      let probe = false;
      if (!READ.has(method) && !(method === "POST" && postAllowed().includes(route))) {
        const opt = await send("OPTIONS", p);
        const allow = (opt.headers.get("allow") || "").toUpperCase().split(/\s*,\s*/).filter(Boolean);
        if (!allow.length) return { error: `self.api could not read which methods ${route} serves (OPTIONS gave ${opt.status}), so ${method} was not sent.` };
        if (allow.includes(method)) return { error: `${route} serves ${method}, which can change state, so self.api will not send it. Allowed for you: GET, HEAD, OPTIONS, and POST on ${postAllowed().join(", ")}.` };
        probe = true;
      }
      const res = await send(method, p, method === "GET" || method === "HEAD" || method === "OPTIONS" ? undefined : args.body);
      const text = method === "HEAD" ? "" : await res.text();
      let body = text; try { body = JSON.parse(text); } catch {}
      if (typeof body === "string" && body.length > MAX_OUT) body = body.slice(0, MAX_OUT) + "…";
      if (typeof body !== "string" && JSON.stringify(body).length > MAX_OUT) body = JSON.stringify(body).slice(0, MAX_OUT) + "…";
      return { ok: res.status < 400, status: res.status, method, path: `/api${p}`, allow: res.headers.get("allow") || undefined, probe: probe || undefined, body };
    },
  };
}
