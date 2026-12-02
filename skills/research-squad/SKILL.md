---
name: research-squad
description: Playbook for running a multi-worker research mission: split the question, research in parallel, verify claims, and merge a cited brief.
---

# Research Squad Playbook

For questions that need breadth (comparisons, market scans, "what's the state
of X"), run a squad research mission instead of a single-agent answer.

1. Frame the question as a concrete, checkable question plus 2-4 independent
   subquestions. Deduplicate overlap before spawning workers.
2. Spawn workers with the minimum browser and fetch grants they need. Every
   factual claim must carry a source URL. A failed worker is a recorded gap,
   not a reason to retry indefinitely.
3. Verify the load-bearing claims by opening cited sources directly. Drop any
   claim whose source does not support it, and distinguish published dates
   from the dates events occurred.
4. Merge one definitive brief: answer first, evidence second, sources last.
   Resolve contradictions explicitly and preserve material uncertainty.
5. Ship the brief with a confidence estimate and a list of what could not be
   independently verified.

Use deep mode with adversarial review waves when accuracy matters more than speed.
