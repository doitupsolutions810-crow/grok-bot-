# CRO-10: workspace retention and coordinator acceptance

The signed worker response is not sufficient by itself to authorize deletion. The coordinator must durably store the evidence manifest first, then acknowledge the exact stored manifest back to the worker.

## Worker response

A terminal execution response includes:

- `evidence`: canonical JSON manifest, including job ID, tenant digest, role, executor, run ID, terminal state, timestamps, test/tool records and artifact SHA-256 inventory.
- `evidence_signature`: Ed25519 signature over the canonical manifest bytes.
- `evidence_digest`: SHA-256 digest of the canonical manifest bytes.

When lifecycle storage is enabled, the worker returns these fields only after the evidence and signature have been committed to its local SQLite WAL database with synchronous=FULL. The digest returned is the one stored by the lifecycle ledger.

## Coordinator acknowledgement

After verifying the Ed25519 signature and committing the manifest to its durable evidence store, the coordinator posts the exact evidence signature and digest to:

`POST /api/swarm/workspaces/acknowledge`

Authorization uses the shared, high-entropy `SWARM_WORKSPACE_ACK_TOKEN` configured independently on the worker and coordinator.

Example JSON body:

```json
{
  "tenant": "tenant-42",
  "jobId": "job-42",
  "evidence_signature": "the-exact-ed25519-signature-from-the-worker",
  "evidence_digest": "the-exact-sha256-digest-from-the-worker"
}
```

A successful response confirms that the receipt was stored. Repeating the same receipt is idempotent. A signature or digest mismatch, unknown job, or non-terminal job is rejected. Do not call this endpoint before the coordinator's evidence transaction has committed.

A coordinator may query a stored job with:

`GET /api/swarm/workspaces/:jobId?tenant=tenant-42`

The same acknowledgement token is required. The route returns the stored manifest, signature, digest, status, acceptance timestamp and cleanup attempt state.

## Retention / cleanup rules

- Workspaces are isolated by tenant/job identity. A completed job identity cannot be reused.
- Each Swarm workspace is owned by a deterministic per-job Linux UID/GID and mode `0700`; Swarm commands run through `runuser` without container-root privileges. Other Swarm job accounts cannot traverse that workspace. The legacy non-Swarm personal terminal path remains root-executed and is outside this strict per-job isolation boundary.
- PID and cancellation markers are stored under `/run/grok-swarm-markers/<workspace-id>`, root-owned with mode `0700`; they never sit in world-writable `/tmp`. Peers cannot list, read, replace or pre-create another job's cancellation marker.
- The worker persists and verifies signed terminal evidence before replying.
- Retention starts from the terminal timestamp; the default is seven days.
- Cleanup is eligible only after both conditions hold: retention has elapsed and the exact evidence digest/signature has been acknowledged.
- Cleanup is leased transactionally. A second worker cannot claim a live lease; an expired lease can be retried after a process interruption.
- Failed deletions (including disk-full/container errors) leave the evidence and job row intact, clear the lease and record the failure for retry.
- A stale executor instance is converted into a signed failed/interrupted manifest. That manifest is not auto-accepted and cannot be cleaned until the coordinator ingests and acknowledges it.
- Successful filesystem deletion changes the state to `expired`; the immutable signed manifest remains in the SQLite ledger. Cleanup also terminates any remaining processes for that job UID and removes the temporary account/group to prevent identity accumulation.
- PID/cancel metadata lives under `/run/grok-swarm-markers/<workspace-id>` with root ownership and `0700` permissions. On sandbox-container recreation, cleanup can reclaim a leftover workspace only when its directory owner exactly matches that job's deterministic UID; any other owner mismatch is rejected.

## Operational requirements

In Docker Compose deployments, create the external execution network before starting the stack (the CI workflow does this explicitly):

```sh
docker network create swarm-integration
```

When using a custom network name, set `SWARM_INTEGRATION_NETWORK` consistently for the worker and coordinator environment.

Use a persistent writable volume for `/app/data`. Back up `swarm-workspaces.sqlite3` together with its WAL/SHM state using SQLite's online backup mechanism or a quiesced copy; do not copy only the main file while WAL mode is active.

Set `SWARM_WORKSPACE_ACK_TOKEN` to a random secret of at least 32 characters and deliver it to the coordinator through its secret manager. If it is absent or incorrect, acknowledgements are refused and deletion stays disabled by design.

The sandbox's shared Docker volume must be persistent across worker restarts. The runtime uses `/workspace/agents/swarm-<32 hex chars>` for the per-job workspace. Non-Swarm personal terminal workspaces retain their existing path behavior.
