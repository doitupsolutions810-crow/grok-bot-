import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

const SWARM_WORKSPACE = /^swarm-[a-f0-9]{32}$/;
const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";

export function buildWorkspaceCleanupScript(workspaceAgent, {
  workspaceRoot = "/workspace/agents", tempRoot = "/tmp"
} = {}) {
  if (typeof workspaceAgent !== "string" || !SWARM_WORKSPACE.test(workspaceAgent)) {
    throw new TypeError("workspace cleanup requires a generated tenant/job workspace id");
  }
  if (!isAbsolute(workspaceRoot) || !isAbsolute(tempRoot)) {
    throw new TypeError("workspace and temp roots must be absolute paths");
  }
  const root = workspaceRoot.replace(/\/+$/, "");
  const tmp = tempRoot.replace(/\/+$/, "");
  const prefix = "grok-swarm-" + workspaceAgent + "-";
  const lines = [
    "set -eu",
    "base=" + quote(root),
    "tmp=" + quote(tmp),
    "target=" + quote(root + "/" + workspaceAgent),
    "base_real=",
    "target_real=",
    "owner_name=" + quote("s" + workspaceAgent.slice("swarm-".length, "swarm-".length + 31)),
    "owner_hash=$(printf '%s' " + quote(workspaceAgent) + " | sha256sum | cut -c1-8)",
    'owner_uid=$((0x$owner_hash % 3000000000 + 100000))',
    'if [ -L "$base" ]; then echo "workspace root is a symlink" >&2; exit 90; fi',
    'if [ -e "$base" ]; then',
    '  [ -d "$base" ] || { echo "workspace root is not a directory" >&2; exit 91; }',
    '  base_real=$(realpath -e -- "$base") || exit 92',
    '  if [ -L "$target" ]; then echo "workspace target is a symlink" >&2; exit 93; fi',
    '  if [ -e "$target" ]; then',
    '    [ -d "$target" ] || { echo "workspace target is not a directory" >&2; exit 94; }',
    '    target_real=$(realpath -e -- "$target") || exit 95',
    '    [ "$target_real" = "$base_real/' + workspaceAgent + '" ] || { echo "workspace target escapes its root" >&2; exit 96; }',
    "  fi",
    "fi",
    'for pidfile in "$tmp"/' + prefix + '*.pid; do',
    '  [ -e "$pidfile" ] || continue',
    '  cancelfile=$(printf "%s" "$pidfile" | sed "s/\\.pid$/.cancel/")',
    '  if [ -L "$pidfile" ]; then rm -f -- "$pidfile" "$cancelfile"; continue; fi',
    '  if [ -f "$pidfile" ] && [ -n "$target_real" ]; then',
    '    pid=$(cat -- "$pidfile" 2>/dev/null || true)',
    '    case "$pid" in ""|*[!0-9]*) ;; *)',
    '      if [ -r "/proc/$pid/cwd" ]; then',
    '        cwd=$(readlink -f -- "/proc/$pid/cwd" 2>/dev/null || true)',
    '        case "$cwd/" in "$target_real/"*)',
    '          pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d " " || true)',
    '          if [ "$pgid" = "$pid" ]; then',
    '            /bin/kill -TERM -- "-$pid" 2>/dev/null || true',
    '            sleep 0.5',
    '            if [ -d "/proc/$pid" ]; then /bin/kill -KILL -- "-$pid" 2>/dev/null || true; fi',
    "          fi",
    "        ;; esac",
    "      fi",
    "    ;; esac",
    "  fi",
    '  rm -f -- "$pidfile" "$cancelfile"',
    "done",
    'for cancelfile in "$tmp"/' + prefix + '*.cancel; do',
    '  [ -e "$cancelfile" ] || continue',
    '  rm -f -- "$cancelfile"',
    "done",
    'if getent passwd "$owner_name" >/dev/null 2>&1; then',
    '  [ "$(id -u "$owner_name")" = "$owner_uid" ] || { echo "workspace account identity mismatch" >&2; exit 98; }',
    '  pkill -KILL -u "$owner_uid" 2>/dev/null || true',
    '  sleep 0.1',
    '  if pgrep -u "$owner_uid" >/dev/null 2>&1; then echo "workspace processes did not stop" >&2; exit 99; fi',
    '  if [ -n "$target_real" ] && [ -e "$target_real" ]; then',
    '    directory_owner=$(stat -c %u -- "$target_real")',
    '    if [ "$directory_owner" = "$owner_uid" ]; then',
    '      runuser -u "$owner_name" -- chmod -R u+rwX -- "$target_real"',
    '      runuser -u "$owner_name" -- rm -rf --one-file-system -- "$target_real"',
    '    elif [ "$directory_owner" = "0" ]; then',
    '      rm -rf --one-file-system -- "$target_real"',
    '    else echo "workspace directory owner mismatch" >&2; exit 100; fi',
    '  fi',
    '  userdel "$owner_name"',
    '  groupdel "$owner_name" 2>/dev/null || true',
    'elif getent group "$owner_name" >/dev/null 2>&1; then groupdel "$owner_name" 2>/dev/null || true',
    'fi',
    'if [ -n "$target_real" ] && [ -e "$target_real" ]; then',
    '  [ "$(stat -c %u -- "$target_real")" = "0" ] || { echo "orphaned workspace is not root-owned" >&2; exit 101; }',
    '  rm -rf --one-file-system -- "$target_real"',
    'fi',
    'printf "%s\\n" "workspace cleanup verified"'
  ];
  return lines.join("\n");
}

export function createTerminalTool({
  execFileImpl = execFile,
  uuid = randomUUID,
  workspaceRoot = process.env.GROK_WORKSPACE_ROOT || "/workspace/agents",
  tempRoot = "/tmp"
} = {}) {
  if (!isAbsolute(workspaceRoot) || !isAbsolute(tempRoot)) {
    throw new TypeError("terminal paths must be absolute");
  }
  const safeRoot = workspaceRoot.replace(/\/+$/, "");
  const safeTemp = tempRoot.replace(/\/+$/, "");
  return {
    name: "terminal",
    description: "Run commands inside the agent's isolated persistent sandbox workspace. Swarm jobs receive a unique tenant/job path.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Shell command to execute" } },
      required: ["command"]
    },
    async run({ command }, ctx) {
      if (typeof command !== "string" || !command.trim() || command.length > 20000) {
        return { ok: false, cwd: "", stdout: "", stderr: "command must contain 1..20000 characters" };
      }
      if (ctx?.signal?.aborted) {
        return { ok: false, cwd: "", stdout: "", stderr: "command cancelled before start" };
      }
      const container = (process.env.ALLOWED_TERMINAL_CONTAINERS || "grok-sandbox").split(",")[0].trim();
      const agent = String(ctx?.agent || "main");
      const slug = SWARM_WORKSPACE.test(agent) ? agent : agent.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32) || "main";
      const isSwarmWorkspace = SWARM_WORKSPACE.test(agent);
      const workspaceUser = isSwarmWorkspace ? "s" + agent.slice("swarm-".length, "swarm-".length + 31) : "";
      const home = safeRoot + "/" + slug;
      const id = String(uuid()).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
      if (!id) return { ok: false, cwd: home, stdout: "", stderr: "could not create a safe command id" };
      const pidFile = safeTemp + "/grok-swarm-" + slug + "-" + id + ".pid";
      const cancelFile = safeTemp + "/grok-swarm-" + slug + "-" + id + ".cancel";
      const qHome = quote(home), qPid = quote(pidFile), qCancel = quote(cancelFile);
      const userSetup = isSwarmWorkspace ? [
        'command -v getent >/dev/null 2>&1 && command -v id >/dev/null 2>&1 && command -v groupadd >/dev/null 2>&1 && command -v useradd >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1 && command -v sed >/dev/null 2>&1 || { echo "account isolation tools are missing" >&2; exit 97; }',
        "user_hash=$(printf '%s' " + quote(agent) + " | sha256sum | cut -c1-8)",
        "uid=$((0x$user_hash % 3000000000 + 100000))",
        'sed -i -E "s/^[[:space:]]*UID_MIN[[:space:]].*/UID_MIN 100000/" /etc/login.defs',
        'sed -i -E "s/^[[:space:]]*UID_MAX[[:space:]].*/UID_MAX 3000099999/" /etc/login.defs',
        'sed -i -E "s/^[[:space:]]*GID_MIN[[:space:]].*/GID_MIN 100000/" /etc/login.defs',
        'sed -i -E "s/^[[:space:]]*GID_MAX[[:space:]].*/GID_MAX 3000099999/" /etc/login.defs',
        "username=" + quote(workspaceUser),
        'if getent passwd "$username" >/dev/null 2>&1; then',
        '  [ "$(id -u "$username")" = "$uid" ] || { echo "workspace UID identity mismatch" >&2; exit 98; }',
        'else',
        '  if getent passwd "$uid" >/dev/null 2>&1; then echo "workspace UID collision" >&2; exit 99; fi',
        '  groupadd --gid "$uid" "$username" || exit 100',
        '  useradd --uid "$uid" --gid "$uid" --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$username" || exit 101',
        'fi',
        'home_owner=$(stat -c %u -- "$home_real")',
        'if [ "$home_owner" = "0" ]; then chmod 0700 -- "$home_real" && chown "$uid:$uid" -- "$home_real" || exit 102;',
        'elif [ "$home_owner" = "$uid" ]; then runuser -u "$username" -- chmod 0700 -- "$home_real" || exit 103;',
        'else echo "workspace path is owned by another job" >&2; exit 103; fi'
      ].join("\n") : "";
      const prepare = [
        "base=" + quote(safeRoot),
        'if [ -L "$base" ]; then echo "workspace root is a symlink" >&2; exit 90; fi',
        'mkdir -p -- "$base" || exit 91',
        'base_real=$(realpath -e -- "$base") || exit 92',
        'base_owner=$(stat -c %u -- "$base_real")',
        '[ "$base_owner" = "0" ] || { echo "workspace parent must be root-owned" >&2; exit 92; }',
        'chmod 1777 -- "$base_real" || exit 92',
        "home=" + qHome,
        'if [ -L "$home" ]; then echo "workspace path is a symlink" >&2; exit 93; fi',
        'if [ ! -e "$home" ]; then mkdir -m 0700 -- "$home" || exit 94; fi',
        'home_real=$(realpath -e -- "$home") || exit 95',
        'case "$home_real/" in "$base_real/' + slug + '/"*) ;; *) echo "workspace escapes its root" >&2; exit 96;; esac',
        '[ "$home_real" = "$base_real/' + slug + '" ] || exit 97',
        "export home_real"
      ].join("; ") + (userSetup ? "\n" + userSetup : "");
      const inner = isSwarmWorkspace
        ? 'cd "$home_real" && exec runuser -u ' + quote(workspaceUser) +
          ' -- env HOME="$home_real" USER=' + quote(workspaceUser) +
          ' LOGNAME=' + quote(workspaceUser) + " sh -lc " + quote(command)
        : 'cd "$home_real" && ' + command;
      const wrapped = prepare + "; if [ -e " + qCancel + " ]; then rm -f -- " + qCancel + "; exit 143; fi; " +
        "(setsid sh -lc " + quote(inner) + " & child=$!; printf '%s' \"$child\" > " + qPid + "; " +
        "if [ -e " + qCancel + " ]; then /bin/kill -TERM -- \"-$child\" 2>/dev/null || true; fi; " +
        "wait \"$child\"; status=$?; rm -f -- " + qPid + " " + qCancel + "; exit \"$status\")";
      const killRemote = () => {
        const processGuard = isSwarmWorkspace
          ? "expected_uid=$((0x$(printf '%s' " + quote(agent) + " | sha256sum | cut -c1-8) % 3000000000 + 100000)); " +
            "actual_uid=$(stat -c %u -- \"/proc/$p\" 2>/dev/null || true); " +
            "[ \"$actual_uid\" = \"$expected_uid\" ] || pgrep -g \"$p\" -u \"$expected_uid\" >/dev/null 2>&1"
          : "cwd=$(readlink -f -- \"/proc/$p/cwd\" 2>/dev/null || true); case \"$cwd/\" in \"$target/\"*) true ;; *) false ;; esac";
        const killScript =
          "base=" + quote(safeRoot) + "; home=" + qHome + "; marker=" + qCancel + "; pidfile=" + qPid + "; " +
          "if [ ! -L \"$base\" ] && [ ! -L \"$home\" ] && [ -f \"$pidfile\" ] && [ ! -L \"$pidfile\" ]; then " +
          "base_real=$(realpath -e -- \"$base\" 2>/dev/null || true); target=$(realpath -e -- \"$home\" 2>/dev/null || true); " +
          "expected=\"$base_real/" + slug + "\"; " +
          "if [ -n \"$base_real\" ] && [ \"$target\" = \"$expected\" ]; then " +
          "if [ ! -L \"$marker\" ]; then (umask 077; set -C; : > \"$marker\") 2>/dev/null || true; fi; " +
          "p=$(cat -- \"$pidfile\" 2>/dev/null || true); case \"$p\" in \"\"|*[!0-9]*) ;; *) " +
          "if [ -r \"/proc/$p/cwd\" ]; then pgid=$(ps -o pgid= -p \"$p\" 2>/dev/null | tr -d \" \" || true); " +
          "if [ \"$pgid\" = \"$p\" ] && { " + processGuard + "; }; then " +
          "/bin/kill -TERM -- \"-$p\" 2>/dev/null || true; sleep 1; " +
          "if [ -r \"/proc/$p/cwd\" ]; then pgid2=$(ps -o pgid= -p \"$p\" 2>/dev/null | tr -d \" \" || true); " +
          "if [ \"$pgid2\" = \"$p\" ] && { " + processGuard + "; }; then /bin/kill -KILL -- \"-$p\" 2>/dev/null || true; fi; " +
          "fi; fi; fi ;; esac; fi; fi";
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
            ok: !err, cwd: home, stdout: String(stdout).slice(0, 8000),
            stderr: String(stderr || err?.message || "").slice(0, 4000)
          });
        });
      });
    },
    async cleanupWorkspace(workspaceAgent) {
      let script;
      try {
        script = buildWorkspaceCleanupScript(workspaceAgent, { workspaceRoot: safeRoot, tempRoot: safeTemp });
      } catch (error) {
        return { ok: false, error: error.message };
      }
      const container = (process.env.ALLOWED_TERMINAL_CONTAINERS || "grok-sandbox").split(",")[0].trim();
      return await new Promise(resolve => {
        execFileImpl("docker", ["exec", container, "sh", "-lc", script], {
          timeout: 20_000, maxBuffer: 64 * 1024
        }, (err, stdout = "", stderr = "") => {
          resolve({
            ok: !err, removed: !err, stdout: String(stdout).slice(0, 2000),
            error: err ? String(stderr || err.message || "sandbox cleanup failed").slice(0, 1000) : null
          });
        });
      });
    }
  };
}

export const terminalTool = createTerminalTool();
