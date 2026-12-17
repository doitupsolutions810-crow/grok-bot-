import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { buildWorkspaceCleanupScript, createTerminalTool } from "../src/tools/terminal.js";

const swarmId = "swarm-" + "a".repeat(32);

test("terminal runs each ordinary agent inside a stable hashed workspace", async () => {
  const calls = [];
  const tool = createTerminalTool({
    uuid: () => "run-fixed-id",
    execFileImpl: (_file, args, _options, callback) => {
      calls.push(args);
      callback(null, "actual stdout", "");
    }
  });
  const agent = "../../unsafe name";
  const slug = "unsafename";
  const result = await tool.run({ command: "pwd" }, { agent });
  assert.equal(result.ok, true);
  assert.equal(result.cwd, "/workspace/agents/" + slug);
  assert.equal(calls.length, 1);
  assert.match(calls[0][4], /setsid sh -lc/);
  assert.ok(calls[0][4].includes("grok-swarm-" + slug + "-run-fixed-id.pid"));
  assert.match(calls[0][4], /realpath -e/);
  assert.match(calls[0][4], /workspace escapes its root/);
});

test("Swarm workspace identifiers map exactly to one per-job directory and marker prefix", async () => {
  const calls = [];
  const tool = createTerminalTool({
    uuid: () => "swarm-command-1",
    execFileImpl: (_file, args, _options, callback) => { calls.push(args); callback(null, "", ""); }
  });
  const result = await tool.run({ command: "pwd" }, { agent: swarmId });
  assert.equal(result.cwd, "/workspace/agents/" + swarmId);
  assert.ok(calls[0][4].includes("grok-swarm-" + swarmId + "-swarm-command-1.pid"));
  assert.ok(calls[0][4].includes('useradd --uid "$uid" --gid "$uid"'));
  assert.ok(calls[0][4].includes('chown "$uid:$uid" -- "$home_real"'));
  assert.ok(calls[0][4].includes("chmod 0700"));
  assert.ok(calls[0][4].includes('chmod 1777 -- "$base_real"'));
  assert.ok(calls[0][4].includes("marker_root='/run/grok-swarm-markers'"));
  assert.ok(calls[0][4].includes("marker_dir='/run/grok-swarm-markers/" + swarmId + "'"));
  assert.ok(calls[0][4].includes('chmod 0700 -- "$marker_root_real"'));
  assert.ok(calls[0][4].includes('chmod 0700 -- "$marker_dir_real"'));
  assert.equal(calls[0][4].includes("/tmp/grok-swarm-" + swarmId), false);
  assert.ok(calls[0][4].includes("runuser -u"));
  assert.ok(calls[0][4].includes("s" + swarmId.slice("swarm-".length, "swarm-".length + 31)));
  assert.ok(calls[0][4].includes("UID_MAX 3000099999"));
  assert.ok(calls[0][4].includes("GID_MAX 3000099999"));
  assert.ok(calls[0][4].includes("swarm-" + swarmId.slice("swarm-".length)));
  assert.ok(calls[0][4].includes('HOME="$home_real"'));
  const parsed = spawnSync("sh", ["-n", "-c", calls[0][4]], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test("terminal cancellation kills only the command's marker-scoped remote process group", async () => {
  const controller = new AbortController();
  const calls = [];
  const tool = createTerminalTool({
    uuid: () => "cancel-fixed-id",
    execFileImpl: (_file, args, options, callback) => {
      calls.push({ args, options });
      if (calls.length === 1) {
        options.signal.addEventListener("abort", () => callback(new Error("aborted"), "", ""), { once: true });
      } else callback(null, "", "");
      return {};
    }
  });
  const pending = tool.run({ command: "sleep 60" }, { agent: "job-a", signal: controller.signal });
  controller.abort(new Error("lease lost"));
  const result = await pending;
  const slug = "job-a";
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args[4].includes("grok-swarm-" + slug + "-cancel-fixed-id.cancel"));
  assert.match(calls[1].args[4], /kill -TERM/);
  assert.match(calls[1].args[4], /kill -KILL/);
  assert.match(calls[1].args[4], /realpath -e/);
  assert.ok(calls[1].args[4].includes("/proc/$p/cwd"));
  const parsed = spawnSync("sh", ["-n", "-c", calls[1].args[4]], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.match(calls[1].args[4], /pgid2/);
  assert.match(calls[1].args[4], /target/);
});

test("Swarm cancellation validates UID and process-group identity after cwd changes", async () => {
  const controller = new AbortController();
  const calls = [];
  const tool = createTerminalTool({
    uuid: () => "swarm-cancel-cwd",
    execFileImpl: (_file, args, options, callback) => {
      calls.push({ args, options });
      if (calls.length === 1) {
        options.signal.addEventListener("abort", () => callback(new Error("aborted"), "", ""), { once: true });
      } else callback(null, "", "");
      return {};
    }
  });
  const pending = tool.run({ command: "cd /tmp && sleep 60" }, { agent: swarmId, signal: controller.signal });
  controller.abort(new Error("lease lost"));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args[4].includes('stat -c %u -- "/proc/$p"'));
  assert.ok(calls[1].args[4].includes("expected_uid"));
  assert.ok(calls[1].args[4].includes('pgrep -g "$p" -u "$expected_uid"'));
  assert.ok(calls[1].args[4].includes("pgid2"));
  assert.ok(calls[1].args[4].includes("marker_root='/run/grok-swarm-markers'"));
  const parsed = spawnSync("sh", ["-n", "-c", calls[1].args[4]], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test("terminal timeout also requests remote process-group cleanup", async () => {
  const calls = [];
  const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  const tool = createTerminalTool({
    uuid: () => "timeout-fixed-id",
    execFileImpl: (_file, args, _options, callback) => {
      calls.push(args);
      callback(calls.length === 1 ? timeout : null, "", "");
    }
  });
  const result = await tool.run({ command: "sleep 60" }, { agent: "job-b" });
  const slug = "job-b";
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[1][4].includes("grok-swarm-" + slug + "-timeout-fixed-id.cancel"));
});

test("ordinary nonzero command exit does not create a stale cancellation marker", async () => {
  const calls = [];
  const exitError = Object.assign(new Error("command exited 1"), { code: 1, killed: false });
  const tool = createTerminalTool({
    uuid: () => "normal-failure-id",
    execFileImpl: (_file, args, _options, callback) => {
      calls.push(args);
      callback(exitError, "", "test failed");
    }
  });
  const result = await tool.run({ command: "npm test" }, { agent: "job-c" });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
});

test("terminal rejects empty and oversized commands without starting Docker", async () => {
  let calls = 0;
  const tool = createTerminalTool({ execFileImpl: () => { calls++; } });
  assert.equal((await tool.run({ command: "" }, {})).ok, false);
  assert.equal((await tool.run({ command: "x".repeat(20001) }, {})).ok, false);
  assert.equal(calls, 0);
});

test("cleanup script rejects foreign, malformed and traversal workspace identities", () => {
  assert.throws(() => buildWorkspaceCleanupScript("job-a"), /generated tenant\/job/);
  assert.throws(() => buildWorkspaceCleanupScript("swarm-../../etc"), /generated tenant\/job/);
  assert.throws(() => buildWorkspaceCleanupScript(swarmId, { workspaceRoot: "relative/path" }), /absolute/);
  assert.throws(() => buildWorkspaceCleanupScript(swarmId, { markerRoot: "relative/path" }), /absolute/);
});

test("cleanup script scopes PID and cancellation markers to a root-private job directory", () => {
  const markerRoot = "/run/marker root";
  const script = buildWorkspaceCleanupScript(swarmId, {
    workspaceRoot: "/var/lib/crow workspaces", markerRoot
  });
  assert.ok(script.includes("'/var/lib/crow workspaces'"));
  assert.ok(script.includes("'" + markerRoot + "'"));
  assert.ok(script.includes("'" + markerRoot + "/" + swarmId + "'"));
  assert.ok(script.includes("grok-swarm-" + swarmId + "-*.pid"));
  assert.ok(script.includes("grok-swarm-" + swarmId + "-*.cancel"));
  assert.ok(script.includes('stat -c %a -- "$marker_dir_real"'));
  assert.ok(script.includes('pgrep -g "$pid" -u "$owner_uid"'));
  assert.ok(script.includes("pkill -KILL -u \"$owner_uid\""));
  assert.ok(script.includes("pgrep -u \"$owner_uid\""));
  assert.ok(script.includes('runuser -u "$owner_name" -- rm -rf'));
  assert.ok(script.includes('userdel "$owner_name"'));
  assert.ok(script.includes('groupdel "$owner_name"'));
  assert.ok(script.includes('[ -L "$base" ]'));
  assert.ok(script.includes('[ -L "$target" ]'));
  assert.ok(script.includes('[ -L "$marker_dir" ]'));
  assert.ok(script.includes('realpath -e -- "$target"'));
  assert.ok(script.includes("rm -rf --one-file-system"));
  assert.ok(script.includes('chown -R 0:0 -- "$target_real"'));
  const parsed = spawnSync("sh", ["-n", "-c", script], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test("cleanupWorkspace invokes Docker and returns a verified completion result", async () => {
  const calls = [];
  const tool = createTerminalTool({
    workspaceRoot: "/data/workspaces",
    execFileImpl: (_file, args, options, callback) => {
      calls.push({ args, options });
      callback(null, "workspace cleanup verified\n", "");
    }
  });
  const result = await tool.cleanupWorkspace(swarmId);
  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], "exec");
  assert.ok(calls[0].args[4].includes("/data/workspaces/" + swarmId));
});

test("cleanupWorkspace fails closed on invalid workspace IDs and Docker errors", async () => {
  let calls = 0;
  const invalidTool = createTerminalTool({ execFileImpl: () => { calls++; } });
  const invalid = await invalidTool.cleanupWorkspace("../other-job");
  assert.equal(invalid.ok, false);
  assert.equal(calls, 0);

  const failingTool = createTerminalTool({
    execFileImpl: (_file, _args, _options, callback) => callback(new Error("disk full"), "", "no space")
  });
  const failure = await failingTool.cleanupWorkspace(swarmId);
  assert.equal(failure.ok, false);
  assert.match(failure.error, /no space/);
});
