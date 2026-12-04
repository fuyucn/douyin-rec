# Node rolling uploads through the existing queue

## Goal

T-263 / #779: make the approved node-owned rolling design the only implementation for new broadcasts. Remove the experimental old/new switch rather than retaining two upload backends. Related work: #755 (per-part evidence), #744 (upload ownership), #769 (removed whole-order uploading).

## Acceptance

- [x] A sealed rolling part enters the node's existing persistent queue, for standalone and Hub-managed recording.
- [x] Enrollment pins the local source, account, broadcast generation, metadata and execution owner.
- [x] Accepted immutable predecessors permit subsequent submissions without waiting for readback visibility.
- [x] Unknown submissions are never replayed automatically; historical unqualified broadcasts remain protected.
- [x] Authenticated observed membership permits cleanup of only that matching part, independently of broadcast completion.
- [x] Hub reporting projects factual node receipts; no automatic second upload or fallback.
- [x] Restart, delayed visibility, fingerprint drift, cancellation and per-part cleanup have executable coverage.
- [x] Full tests, types and bundle pass on the final candidate; no production operations.

## Architecture

Reuse the recorder seal hook, ProcQueueStore, ProcRunner, native part-delivery target and existing control ledger. Each deployment owns one local SQLite database and the existing configs. No new service, queue, database or configuration switch. Live stream transport and Hub merge uploads are unchanged.

## Throughput checkpoint

- Blocking first steps: pin the qualified rolling enrollment shape before changing defaults.
- Independent workstreams: read-only Hub reporting analysis and independent final review; lead implements runtime changes.
- Shared mutable state: one owner edits runtime; one Vitest invocation with one worker, no nested tests.
- Smallest safe decomposition: enrollment and qualified execution, independent proof-gated cleanup, then factory/settings removal and reporting integration.

## Authorization and exclusions

Owner approved implementation and removal of the old/new switch on 2026-12-03. This does not authorize deployment, real uploads, replay of uncertain historical submissions or source deletion in production. Historical task backfills are a separate operation.

## Residual risks

- A transient final admission failure keeps the source and alerts, but the process may exit before the
  in-memory retry runs. The session is surfaced as unadmitted/manual by the successor and Hub scan;
  automatic replay is deliberately not attempted.
- A same-broadcast successor that meets an already closed predecessor order is held for manual review;
  it never reopens or retries into the closed order.
- Deployment order matters: upgrade workers before (or together with) the master. A new master that
  sees an old worker's legacy `bv`/`confirmed` sidecar holds the broadcast for manual review; sources
  are retained and the hold does not self-heal after the worker is upgraded.
- Season association is best-effort and idempotent. A retryable failure is retried when the part job is
  re-executed, but a completed final part with no later execution leaves `seasonState=pending` as a
  manual follow-up; video submission is never replayed for it.
