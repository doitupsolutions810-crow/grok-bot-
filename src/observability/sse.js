// Server-Sent Events helpers with bounded keepalives for long-running agent work.
// SSE comments are ignored by event parsers but refresh idle body timeouts in clients
// (including Node/Undici's default response-body timeout).

const rawInterval = Number(process.env.GROK_SSE_HEARTBEAT_MS);
const HEARTBEAT_MS = Number.isFinite(rawInterval) && rawInterval > 0
  ? Math.max(250, Math.min(60_000, Math.floor(rawInterval)))
  : 15_000;
const timers = new WeakMap();

function stopHeartbeat(res) {
  const timer = timers.get(res);
  if (timer) clearInterval(timer);
  timers.delete(res);
}

export function sseStart(res) {
  if (!res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "connection": "keep-alive",
      "x-accel-buffering": "no"
    });
  }
  if (timers.has(res)) return;

  // Flush a comment immediately, then keep the connection alive during planning,
  // model inference, tool execution, and lead synthesis.
  try { res.write(": connected\\n\\n"); } catch { return; }
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded) {
      stopHeartbeat(res);
      return;
    }
    try { res.write(": heartbeat\\n\\n"); }
    catch { stopHeartbeat(res); }
  }, HEARTBEAT_MS);
  timer.unref?.();
  timers.set(res, timer);
  res.once?.("close", () => stopHeartbeat(res));
}

export function sseNote(res, obj) {
  try {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\\n\\n`);
  } catch { stopHeartbeat(res); }
}

export function sseDone(res) {
  stopHeartbeat(res);
  try { if (!res.destroyed && !res.writableEnded) res.write("data: [DONE]\\n\\n"); } catch {}
  if (!res.writableEnded) res.end();
}
