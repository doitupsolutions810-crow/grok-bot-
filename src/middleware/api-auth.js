// Control-API auth. /api can create shell-capable agents and apply harness code, so it is never
// open by default: the token is API_TOKEN, or one generated on first boot and kept in
// DATA_DIR/api-token with mode 0600. The generated value is never logged. API_AUTH=off opts
// out, for a machine
// nobody else can reach. GET /api/status and /api/health stay open for boot checks.
import fs from "node:fs";
import crypto from "node:crypto";
import { dataPath } from "../paths.js";

const OPEN = new Set(["GET /status", "GET /health"]);

export function resolveToken({ env = process.env, file = dataPath("api-token"), log = console.log } = {}) {
  if (String(env.API_AUTH || "").toLowerCase() === "off") return null;
  const given = String(env.API_TOKEN || "").trim();
  if (given) {
    if (given.length < 16) throw new Error("API_TOKEN must be at least 16 characters");
    return given;
  }
  try {
    const saved = fs.readFileSync(file, "utf8").trim();
    if (saved.length >= 16) return saved;
  } catch {}
  const t = crypto.randomBytes(24).toString("base64url");
  fs.writeFileSync(file, t + "\n", { mode: 0o600 });
  log("[auth] control API token generated and stored in DATA_DIR/api-token (mode 0600); value omitted");
  return t;
}

function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// extra(token) lets session tokens from POST /api/auth/token count too.
// Round 61 (the council's own proposal in CI 50237955848, "simulate an attacker attempting to brute force
// API tokens"): nothing limited wrong guesses. A client address with maxFails wrong tokens inside windowMs
// now gets 429 with Retry-After until the window passes; a right token clears its count.
export function apiAuth({ token, extra = () => false, maxFails = Number(process.env.API_AUTH_MAX_FAILS) || 20,
                          windowMs = 60_000, now = () => Date.now() } = {}) {
  const fails = new Map();   // ip -> { n, since }
  return (req, res, next) => {
    if (!token) return next();
    const path = req.path.replace(/\/+$/, "") || "/";
    if (OPEN.has(`${req.method} ${path}`)) return next();
    const ip = String(req.ip || req.socket?.remoteAddress || "?");
    const t = now();
    let f = fails.get(ip);
    if (f && t - f.since >= windowMs) { fails.delete(ip); f = null; }
    if (f && f.n >= maxFails) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((f.since + windowMs - t) / 1000))));
      return res.status(429).json({ error: "too many failed API token attempts; try again later" });
    }
    const h = String(req.headers.authorization || "");
    const got = (/^Bearer\s+(.+)$/i.exec(h)?.[1] || String(req.query?.token || "")).trim();
    if (got && (same(got, token) || extra(got))) { fails.delete(ip); return next(); }
    if (got) {
      if (fails.size > 10_000) for (const [k, v] of fails) if (t - v.since >= windowMs) fails.delete(k);
      if (f) f.n++; else fails.set(ip, { n: 1, since: t });
    }
    res.status(401).json({ error: "unauthorized: send Authorization: Bearer <API token>" });
  };
}
