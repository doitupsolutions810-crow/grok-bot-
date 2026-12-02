const HOST_MODE = "host-process-restricted";
const FIRECRACKER_MODE = "firecracker";

export function getResearchExecutionStatus(env = process.env, firecrackerStatus = null) {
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
  if (requested === FIRECRACKER_MODE) {
    const ready = firecrackerStatus?.ready === true;
    return {
      requested_mode: requested,
      active_mode: ready ? FIRECRACKER_MODE : null,
      ready,
      isolation_boundary: ready ? "firecracker-jailer-kvm-vsock-no-guest-network" : "disabled",
      microvm_executor_integrated: true,
      production_ready: false,
      reason: ready
        ? "Firecracker jailer/KVM guest and its pinned image passed host preflight; production readiness still requires deployment and runtime verification."
        : String(firecrackerStatus?.reason || "Firecracker mode is explicitly requested but its host/image preflight has not passed.")
    };
  }
  return {
    requested_mode: requested,
    active_mode: null,
    ready: false,
    isolation_boundary: "disabled",
    microvm_executor_integrated: false,
    production_ready: false,
    reason: "Requested execution mode is unavailable. Jobs fail closed until a supported executor is configured and verified."
  };
}
