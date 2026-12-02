const HOST_MODE = "host-process-restricted";
const FIRECRACKER_MODE = "firecracker";

export function getResearchExecutionStatus(env = process.env, microVMStatus = null) {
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
  if (requested === FIRECRACKER_MODE && microVMStatus?.ready === true &&
      microVMStatus?.microvm_executor_integrated === true && microVMStatus?.version &&
      microVMStatus?.assets?.kernel?.sha256 && microVMStatus?.assets?.rootfs?.sha256) {
    return {
      requested_mode: requested,
      active_mode: FIRECRACKER_MODE,
      ready: true,
      isolation_boundary: "firecracker-jailer-kvm-vsock-no-guest-network",
      microvm_executor_integrated: true,
      production_ready: false,
      version: microVMStatus.version,
      reason: "Pinned Firecracker host preflight passed. Production enablement still requires real-host teardown, egress and workload-identity acceptance."
    };
  }
  return {
    requested_mode: requested,
    active_mode: null,
    ready: false,
    isolation_boundary: "disabled",
    microvm_executor_integrated: microVMStatus?.microvm_executor_integrated === true,
    production_ready: false,
    reason: requested === FIRECRACKER_MODE
      ? (microVMStatus?.reason || "Firecracker host preflight has not passed; research execution remains disabled.")
      : "Requested execution mode is unavailable. Jobs fail closed and do not fall back to host-process execution."
  };
}
