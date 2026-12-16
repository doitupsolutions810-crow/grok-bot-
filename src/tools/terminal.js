import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

const SWARM_WORKSPACE = /^swarm-[a-f0-9]{32}$/;

export function buildWorkspaceCleanupScript(workspaceAgent, {
  workspaceRoot = "/workspace/agents", tempRoot = "/tmp"
} = {}) {
  if (typeof workspaceAgent !== "string" || !SWARM_WORKSPACE.test(workspaceAgent)) {
    throw new TypeError("workspace cleanup requires a generated tenant/job workspace id");
  }
  if (!isAbsolute(workspaceRoot) || !isAbsolute(tempRoot)) {
    throw new TypeError("workspace and temp roots must be absolute paths");
  }
  const base = quote(workspaceRoot.replace(/\/+$/, ""));
  const tmp = quote(tempRoot.replace(/\/+$/, ""));
  const target = base + "/" + workspaceAgent;
  const prefix = "grok-swarm-" + workspaceAgent + "-";
  return [
    "set -eu",
    "base=" + base,
    "tmp=" + tmp,
    "target=" + quote(target),
    "base_real=",
    "target_real=",
    'if [ -L "$base" ]; then echo "workspace root is a symlink" >&2; exit 90; fi',
    'if [ -e "$base" ]; then',
    '  [ -d "$base" ] || { echo "workspace root is not a directory" >&2; exit 91; }',
    '  base_real=$(realpath -e -- "$base") || exit 92',
    '  if [ -L "$target" ]; then echo "workspace target is a symlink" >&2; exit 93; fi',
    '  if [ -e "$target" ]; then',
    '    [ -d "$target" ] || { echo "workspace target is not a directory" >&2; exit 94; }',
    '    target_real=$(realpath -e -- "$target") || exit 95',
    '    case "$target_real/" in "$base_real"/*) ;; *) echo "workspace target escapes its root" >&2; exit 96;; esac',
    '    [ "$target_real" != "$base_real" ] || { echo "refusing to remove workspace root" >&2; exit 97; }',
    "  fi",
    "fi",
    'for pidfile in "$tmp"/' + prefix + '*.pid; do',
    '  [ -e "$pidfile" ] || continue',
    '  cancelfile= "'" + String(value).replace(/'/g, "'\\''") + "'";

export function createTerminalTool({ execFileImpl = execFile, uuid = randomUUID } = {}) {
  return {
    name: "terminal",
    description: "Run a shell command in the user's personal sandbox container and return stdout/stderr. Your working directory is your own persistent home.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Shell command to execute" } },
      required: ["command"]
    },
    async run({ command }, ctx) {
      if (typeof command !== "string" || !command.trim() || command.length > 20000) {
        return { ok: false, cwd: "", stdout: "", stderr: "command must contain 1..20000 characters" };
      }
      if (ctx?.signal?.aborted) return { ok: false, cwd: "", stdout: "", stderr: "command cancelled before start" };
      const container = (process.env.ALLOWED_TERMINAL_CONTAINERS || "grok-sandbox").split(",")[0].trim();
      const slug = String(ctx?.agent || "main").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32) || "main";
      const home = `/workspace/agents/${slug}`;
      const id = uuid();
      const pidFile = `/tmp/grok-swarm-${id}.pid`;
      const cancelFile = `/tmp/grok-swarm-${id}.cancel`;
      const qHome = quote(home);
      const qPid = quote(pidFile);
      const qCancel = quote(cancelFile);
      const inner = `cd ${qHome} && ${command}`;
      const wrapped = `mkdir -p ${qHome} && if [ -e ${qCancel} ]; then rm -f ${qCancel}; exit 143; fi; (setsid sh -lc ${quote(inner)} & child=$!; printf '%s' "$child" > ${qPid}; if [ -e ${qCancel} ]; then /bin/kill -TERM -- "-$child" 2>/dev/null || true; fi; wait "$child"; status=$?; rm -f ${qPid} ${qCancel}; exit "$status")`;
      const killRemote = () => {
        const killScript = `: > ${qCancel}; if [ -r ${qPid} ]; then p=$(cat ${qPid}); case "$p" in ""|*[!0-9]*) ;; *) /bin/kill -TERM -- "-$p" 2>/dev/null || true; sleep 1; /bin/kill -KILL -- "-$p" 2>/dev/null || true;; esac; fi`;
        execFileImpl("docker", ["exec", container, "sh", "-lc", killScript], {
          timeout: 5000, maxBuffer: 64 * 1024
        }, () => {});
      };
      return await new Promise(resolve => {
        let cancelStarted = false;
        const cancel = () => {
          if (cancelStarted) return;
          cancelStarted = true;
          killRemote();
        };
        ctx?.signal?.addEventListener("abort", cancel, { once: true });
        execFileImpl("docker", ["exec", container, "sh", "-lc", wrapped], {
          timeout: 30_000, maxBuffer: 1024 * 1024, signal: ctx?.signal
        }, (err, stdout = "", stderr = "") => {
          if (err && (ctx?.signal?.aborted || err.killed || err.signal || err.code === "ETIMEDOUT" || err.name === "AbortError")) cancel();
          ctx?.signal?.removeEventListener("abort", cancel);
          resolve({
            ok: !err,
            cwd: home,
            stdout: String(stdout).slice(0, 8000),
            stderr: String(stderr || err?.message || "").slice(0, 4000)
          });
        });
      });
    }
  };
}

export const terminalTool = createTerminalTool();
 + '{pidfile%.pid}.cancel',
    '  if [ -L "$pidfile" ]; then rm -f -- "$pidfile" "$cancelfile"; continue; fi',
    '  if [ -f "$pidfile" ] && [ -n "$target_real" ]; then',
    '    pid=$(cat -- "$pidfile" 2>/dev/null || true)',
    '    case "$pid" in ""|*[!0-9]*) ;; *)',
    '      if [ -r "/proc/$pid/cwd" ]; then',
    '        cwd=$(readlink -f -- "/proc/$pid/cwd" 2>/dev/null || true)',
    '        if [ "$cwd" = "$target_real" ]; then',
    '          /bin/kill -TERM -- "-$pid" 2>/dev/null || true',
    '          sleep 0.25',
    '          /bin/kill -KILL -- "-$pid" 2>/dev/null || true',
    "        fi",
    "      fi",
    "    ;; esac",
    "  fi",
    '  rm -f -- "$pidfile" "$cancelfile"',
    "done",
    'for cancelfile in "$tmp"/' + prefix + '*.cancel; do',
    '  [ -e "$cancelfile" ] || continue',
    '  rm -f -- "$cancelfile"',
    "done",
    'if [ -n "$target_real" ]; then rm -rf --one-file-system -- "$target_real"; fi',
    'printf "%s\\n" "workspace cleanup verified"'
  ].join("\n");
}

const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";

export function createTerminalTool({ execFileImpl = execFile, uuid = randomUUID } = {}) {
  return {
    name: "terminal",
    description: "Run a shell command in the user's personal sandbox container and return stdout/stderr. Your working directory is your own persistent home.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Shell command to execute" } },
      required: ["command"]
    },
    async run({ command }, ctx) {
      if (typeof command !== "string" || !command.trim() || command.length > 20000) {
        return { ok: false, cwd: "", stdout: "", stderr: "command must contain 1..20000 characters" };
      }
      if (ctx?.signal?.aborted) return { ok: false, cwd: "", stdout: "", stderr: "command cancelled before start" };
      const container = (process.env.ALLOWED_TERMINAL_CONTAINERS || "grok-sandbox").split(",")[0].trim();
      const slug = String(ctx?.agent || "main").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32) || "main";
      const home = `/workspace/agents/${slug}`;
      const id = uuid();
      const pidFile = `/tmp/grok-swarm-${id}.pid`;
      const cancelFile = `/tmp/grok-swarm-${id}.cancel`;
      const qHome = quote(home);
      const qPid = quote(pidFile);
      const qCancel = quote(cancelFile);
      const inner = `cd ${qHome} && ${command}`;
      const wrapped = `mkdir -p ${qHome} && if [ -e ${qCancel} ]; then rm -f ${qCancel}; exit 143; fi; (setsid sh -lc ${quote(inner)} & child=$!; printf '%s' "$child" > ${qPid}; if [ -e ${qCancel} ]; then /bin/kill -TERM -- "-$child" 2>/dev/null || true; fi; wait "$child"; status=$?; rm -f ${qPid} ${qCancel}; exit "$status")`;
      const killRemote = () => {
        const killScript = `: > ${qCancel}; if [ -r ${qPid} ]; then p=$(cat ${qPid}); case "$p" in ""|*[!0-9]*) ;; *) /bin/kill -TERM -- "-$p" 2>/dev/null || true; sleep 1; /bin/kill -KILL -- "-$p" 2>/dev/null || true;; esac; fi`;
        execFileImpl("docker", ["exec", container, "sh", "-lc", killScript], {
          timeout: 5000, maxBuffer: 64 * 1024
        }, () => {});
      };
      return await new Promise(resolve => {
        let cancelStarted = false;
        const cancel = () => {
          if (cancelStarted) return;
          cancelStarted = true;
          killRemote();
        };
        ctx?.signal?.addEventListener("abort", cancel, { once: true });
        execFileImpl("docker", ["exec", container, "sh", "-lc", wrapped], {
          timeout: 30_000, maxBuffer: 1024 * 1024, signal: ctx?.signal
        }, (err, stdout = "", stderr = "") => {
          if (err && (ctx?.signal?.aborted || err.killed || err.signal || err.code === "ETIMEDOUT" || err.name === "AbortError")) cancel();
          ctx?.signal?.removeEventListener("abort", cancel);
          resolve({
            ok: !err,
            cwd: home,
            stdout: String(stdout).slice(0, 8000),
            stderr: String(stderr || err?.message || "").slice(0, 4000)
          });
        });
      });
    }
  };
}

export const terminalTool = createTerminalTool();
