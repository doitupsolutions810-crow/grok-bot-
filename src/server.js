import express from "express";
import { bootDocker } from "./boot/docker.js";
import { preinstall } from "./boot/preinstall.js";
import { selftest } from "./boot/selftest.js";
import { makeRouter } from "./router.js";
import { loadMCPTools } from "./tools/mcp.js";
import { loadAgents, listBots } from "./agents/registry.js";
import { dispatch } from "./agents/team.js";
import { runAgent } from "./agents/runtime.js";
import { terminalTool } from "./tools/terminal.js";
import { browserTool } from "./tools/browser.js";
import { webFetchTool } from "./tools/web.js";
import { ragTool } from "./rag/index.js";
import { xSearchTool, xPostTool } from "./tools/xfeed.js";
import { imagegenTool } from "./tools/imagegen.js";
import { visionTool } from "./tools/vision.js";
import { taskBoardTool } from "./agents/taskboard.js";
import { teamAskTool } from "./agents/team.js";
import { spawnTool } from "./tools/spawn.js";
import { avroneTool } from "./tools/avrone.js";
import { skillTools, playbookTools } from "./tools/skills.js";
import { startXTrigger } from "./tools/xtrigger.js";
import { traceTools } from "./observability/traces.js";
import { createSwarmExecutor, readPrivateKey, tokenMatches, validateCoordinatorClaim } from "./swarm/executor.js";
import { WorkspaceLifecycle, WorkspaceConflictError } from "./swarm/workspace-lifecycle.js";

const PORT = process.env.PORT || 3000;

function boundedInt(name, fallback, min, max) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function startWorkspaceMaintenance(lifecycle) {
  const startup = lifecycle.recoverInterrupted();
  if (startup.recovered) console.warn("[swarm] recovered interrupted workspaces:", startup.recovered);
  lifecycle.startHeartbeat(boundedInt("SWARM_WORKSPACE_HEARTBEAT_MS", 20_000, 1000, 60_000));
  const timer = setInterval(async () => {
    try {
      const recovery = lifecycle.recoverInterrupted();
      const cleanup = await lifecycle.cleanupEligible(
        workspaceAgent => terminalTool.cleanupWorkspace(workspaceAgent),
        { limit: boundedInt("SWARM_WORKSPACE_CLEANUP_BATCH", 20, 1, 100) }
      );
      if (recovery.recovered || cleanup.claimed || cleanup.failed.length) {
        console.log("[swarm] workspace maintenance", JSON.stringify({
          recovered: recovery.recovered, claimed: cleanup.claimed,
          expired: cleanup.expired.length, failed: cleanup.failed.length
        }));
      }
    } catch (error) {
      console.warn("[swarm] workspace maintenance deferred:", String(error?.message || error).slice(0, 400));
    }
  }, boundedInt("SWARM_WORKSPACE_CLEANUP_INTERVAL_MS", 60_000, 5000, 3_600_000));
  timer.unref?.();
  return timer;
}

async function main() {
  // 1. Connect to the host's Docker installation (real socket / socket-proxy)
  const docker = await bootDocker();

  // 2. Pre-install: pull images, pull LLM/embedding models, start sidecars
  await preinstall(docker);

  // 3. Live tools — every one of these is a real, running capability
  const baseTools = [
    terminalTool, browserTool, webFetchTool, ragTool,
    xSearchTool, xPostTool, imagegenTool, visionTool,
    taskBoardTool(),                       // run-scoped task board (Avrone)
    teamAskTool(() => tools),              // delegate to a named teammate
    spawnTool(() => tools),                // depth-limited subagent spawn
    avroneTool,                            // the concluding system bridge: delegate to AVRONE's squad
    ...skillTools(),                       // recorded browser skills → tools
    ...playbookTools()                     // skill.list / skill.load (SKILL.md playbooks)
  ];

  // 4. Real MCP servers: handshake at boot, tools registered live
  const mcp = await loadMCPTools(loadAgents().mcpServers)
    .catch(err => { console.warn("[boot] MCP load failed:", err.message); return []; });

  // 5. Wrap everything with the hash-chained trace ledger (ctx passes through)
  const tools = traceTools([...baseTools, ...mcp]);

  // 5a. Signed Swarm executor plus durable workspace lifecycle. A missing
  // signing key disables both execution and automatic deletion.
  let swarmExecutor = null;
  let workspaceLifecycle = null;
  try {
    const privateKeyPem = readPrivateKey(process.env.SWARM_EXECUTOR_PRIVATE_KEY_FILE || "");
    if (privateKeyPem && process.env.SWARM_EXECUTOR_ID) {
      const executorId = process.env.SWARM_EXECUTOR_ID;
      const lifecycle = new WorkspaceLifecycle({
        dbPath: process.env.SWARM_WORKSPACE_DB || "/app/data/swarm-workspaces.sqlite3",
        retentionMs: boundedInt("SWARM_WORKSPACE_RETENTION_DAYS", 7, 1, 3650) * 24 * 60 * 60 * 1000,
        cleanupLeaseMs: boundedInt("SWARM_WORKSPACE_CLEANUP_LEASE_MS", 120_000, 10_000, 900_000),
        staleInstanceMs: boundedInt("SWARM_WORKSPACE_STALE_INSTANCE_MS", 120_000, 30_000, 900_000),
        executorId, privateKeyPem
      });
      swarmExecutor = createSwarmExecutor({
        tools, runAgent, executorId, privateKeyPem, workspaceLifecycle: lifecycle,
        defaultRepository: process.env.SWARM_DEFAULT_REPOSITORY || "",
        defaultBranch: process.env.SWARM_DEFAULT_BRANCH || "",
        maxConcurrency: Number(process.env.SWARM_EXECUTOR_MAX_CONCURRENCY || 4)
      });
      workspaceLifecycle = lifecycle;
      startWorkspaceMaintenance(workspaceLifecycle);
      console.log("[swarm] signed specialist execution and evidence-protected workspace retention configured");
    } else {
      console.log("[swarm] specialist execution and workspace cleanup disabled: signing key or executor ID missing");
    }
  } catch (error) {
    workspaceLifecycle?.close();
    workspaceLifecycle = null;
    swarmExecutor = null;
    console.warn("[swarm] specialist execution bridge disabled:", error.message);
  }

  // 6. Live self-test: prove every subsystem works before serving traffic
  const test = await selftest({ tools, docker });
  if (!test.ok) {
    console.error("[boot] self-test failed:", JSON.stringify(test.results.filter(r => !r.ok)));
    if (process.env.BOOT_STRICT !== "false") process.exit(1);
  }
  console.log(`[boot] self-test passed (${test.results.filter(r => r.ok).length}/${test.results.length})`);
  console.log(`[boot] ${tools.length} live tools: ${tools.map(t => t.name).join(", ")}`);
  console.log(`[boot] teammates: ${listBots().map(b => `${b.emoji || "🤖"} ${b.name}`).join(" · ") || "none yet"}`);

  // 7. X triggers: @bot mentions become tasks, routed by the chief of staff
  startXTrigger(async text => {
    const agent = dispatch(text);
    console.log(`[x-trigger] routed mention to ${agent.id}: ${text.slice(0, 80)}`);
    await runAgent(agent, text, tools).catch(e => console.warn(`[x-trigger] failed: ${e.message}`));
  });

  // 8. Serve
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.post("/api/swarm/execute", async (req, res) => {
    const { jobId, tenant, role, objective, workerId, claimToken } = req.body || {};
    if (!["debugger", "coder", "tester", "governance"].includes(role)) {
      return res.status(400).json({ error: "unknown specialist role" });
    }
    const expected = process.env["SWARM_EXECUTOR_" + role.toUpperCase() + "_TOKEN"] || "";
    const authorization = String(req.headers.authorization || "");
    const match = /^Bearer ([A-Za-z0-9._~+\\/-]{32,512})$/.exec(authorization);
    if (!tokenMatches(expected, match?.[1])) return res.status(401).json({ error: "unauthorized specialist worker" });
    if (typeof jobId !== "string" || typeof tenant !== "string" || typeof workerId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId)
        || typeof claimToken !== "string" || claimToken.length < 32) {
      return res.status(400).json({ error: "jobId, workerId, and claimToken are required" });
    }
    if (!swarmExecutor) return res.status(503).json({ error: "signed specialist executor is not configured" });
    const coordinatorUrl = (process.env.SWARM_COORDINATOR_URL || "").replace(/\\/+$/, "");
    const coordinatorToken = String(req.headers["x-swarm-coordinator-token"] || "");
    if (!coordinatorUrl || coordinatorToken.length < 32 || coordinatorToken.length > 512) {
      return res.status(503).json({ error: "coordinator claim-validation bridge is not configured" });
    }
    const controller = new AbortController();
    const abortOnDisconnect = () => {
      if (!res.writableEnded && !controller.signal.aborted) controller.abort(new Error("worker disconnected"));
    };
    req.on("aborted", abortOnDisconnect);
    res.on("close", abortOnDisconnect);
    try {
      const validation = await validateCoordinatorClaim({
        coordinatorUrl, role, jobId, tenant, workerId, claimToken, coordinatorToken,
        signal: controller.signal
      });
      if (!validation.ok) return res.status(validation.status).json({ error: validation.error });
      const result = await swarmExecutor({ jobId, tenant, role, objective, signal: controller.signal });
      if (result.status === 429) res.setHeader("Retry-After", "10");
      if (!res.writableEnded) return res.status(result.status).json(result.body);
    } catch (error) {
      if (!res.writableEnded) return res.status(controller.signal.aborted ? 409 : 503).json({ error: error.message || "specialist execution bridge unavailable" });
    }
  });
  const workspaceAckAuthorized = req => {
    const expected = process.env.SWARM_WORKSPACE_ACK_TOKEN || "";
    const authorization = String(req.headers.authorization || "");
    const match = /^Bearer ([A-Za-z0-9._~+\/-]{32,512})$/.exec(authorization);
    return tokenMatches(expected, match?.[1]);
  };
  app.post("/api/swarm/workspaces/acknowledge", (req, res) => {
    if (!workspaceLifecycle) return res.status(503).json({ error: "workspace lifecycle is not configured" });
    if (!workspaceAckAuthorized(req)) return res.status(401).json({ error: "unauthorized coordinator receipt" });
    const body = req.body || {};
    try {
      const receipt = workspaceLifecycle.acknowledge({
        tenant: body.tenant, jobId: body.jobId,
        evidenceSignature: body.evidence_signature, evidenceDigest: body.evidence_digest
      });
      return res.status(200).json(receipt);
    } catch (error) {
      const status = error instanceof WorkspaceConflictError ? 409 : 422;
      return res.status(status).json({ error: String(error?.message || error).slice(0, 300) });
    }
  });
  app.get("/api/swarm/workspaces/:jobId", (req, res) => {
    if (!workspaceLifecycle) return res.status(503).json({ error: "workspace lifecycle is not configured" });
    if (!workspaceAckAuthorized(req)) return res.status(401).json({ error: "unauthorized coordinator request" });
    try {
      const record = workspaceLifecycle.get({ tenant: req.query.tenant, jobId: req.params.jobId });
      if (!record) return res.status(404).json({ error: "workspace job not found" });
      return res.status(200).json(record);
    } catch (error) {
      return res.status(422).json({ error: String(error?.message || error).slice(0, 300) });
    }
  });
  app.use("/api", makeRouter({ tools, docker }));
  app.get("/api/status", (req, res) => res.json({
    ready: test.ok, degraded: !test.ok, tools: tools.map(t => t.name), selftest: test.results
  }));
  app.use(express.static("public"));       // web console (public/index.html)

  app.listen(PORT, () => console.log(`[boot] Grok Bot fully live on :${PORT}`));
}

main().catch(err => { console.error("[boot] fatal:", err); process.exit(1); });
