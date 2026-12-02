---
name: incident-triage
description: Playbook for triaging a production incident end-to-end: reproduce, assess blast radius, stabilize, verify recovery, and write the postmortem.
---

# Incident Triage Playbook

Use this checklist in order. Keep the incident record in `task.board` so the
rest of the squad can see current ownership and status. Tool calls must remain
inside the assigned sandbox and capability grants. Use the agent's terminal only
when the task requires command execution; do not assume host-level access.

1. Reproduce the failure with `shell`; use a bounded `python` script when a
   deterministic request, parser, or data-state reproducer is needed. Record
   the exact command, exit code, timestamp, and sanitized output.
2. Assess blast radius. Check service health, logs, affected jobs, and data
   integrity. Use `memory_recall` to find prior incidents with the same
   signature, but treat recalled notes as leads rather than proof.
3. Stabilize with the narrowest reversible mitigation. Use `env_install`
   only inside an isolated worker sandbox when a missing diagnostic dependency
   is necessary; never install packages onto the host or production runtime.
   Rollbacks, destructive commands, and privilege changes require human approval.
4. Verify by rerunning the exact reproduction and checking service health,
   ledger integrity, and relevant regression tests. Use `evolve_propose` to
   submit a reviewed code fix; do not patch or promote production directly.
5. Preserve the sanitized logs, reproduction, and test evidence with
   `artifact_save`. Write a postmortem with timeline, impact, root cause,
   remediation, and one concrete prevention action.

Never mark an incident resolved until the reproduction and recovery checks
pass twice in separate runs.
