const HOST_MODE = "host-process-restricted";

export function getResearchExecutionStatus(env = process.env) {
  const requested = String(env.AVRONE_I2_EXECUTION_MODE || HOST_MODE).toLowerCase();
  if (requested === HOST_MODE) {
    return {
      requested_mode: requested,
      active_mode: HOST_MODE,
      ready: true,
      isolation_boundary: "fixed-research-agent-tool-allowlist-plus-host-netguard",
      microvm_executor_integrated: false,
      production_ready: false,
      reason: "Research runs in the Grok-Bot service process with a fixed read-only toolset; this is not a per-task microVM."
    };
  }
  return {
    requested_mode: requested,
    active_mode: null,
    ready: false,
    isolation_boundary: "disabled",
    microvm_executor_integrated: false,
    production_ready: false,
    reason: "Requested execution mode is unavailable. Jobs fail closed until a dedicated Kata/Firecracker executor adapter is installed and verified."
  };
}
