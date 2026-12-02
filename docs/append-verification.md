# Append submission and part visibility

Issue #737 separates successful submission from public-view visibility. A successful biliup command may be accepted before the public part list refreshes. That delay must not block later master-pipeline uploads.

The master opts into deferred append verification only when it has both a part-count reader and a plain-part ledger baseline for the existing final readback. The target then returns accepted, not observed. Unknown responses and real command failures keep their previous duplicate-prevention behavior.

Merged, segmented and resumed master uploads use the same eligibility check. The existing final readback compares the completed submission plan with the remote part count before source cleanup. Missing, extra or unreadable parts retain all video sources and completed stage outputs for manual review. A successful submission is never permission to delete the last source copy.

Legacy rolling uploads use a conservative hold, not immediate count-based proof. Create and append use proof-only requests to prevent hidden line resubmission. An accepted receipt is persisted separately from confirmed parts and is never retried after restart or takeover. Until every accepted predecessor has a matching qualified native-member observation, the next dependent append is held before writing its intent: later parts stay pending, not ambiguous. A successor also cannot take over or inherit that predecessor's BV, even when the predecessor is marked closed; accepted entries do not count as verified inherited parts.

This hold is necessary because biliup append reads the current whole part list and overwrites it after adding the new part (see `packages/bilibili-upload/src/run-biliup.ts:308`). Acceptance alone cannot prove that the earlier part will be included in that overwrite. Counts alone cannot attribute a native member to its source or authorize cleanup. The current production target only supplies counts, not qualified native-member attribution; without an asynchronous qualified observer, rolling uploads remain held for manual review and cleanup is blocked. Preserve production sources; neither a count match nor a closed session releases this hold.

The nonblocking independent queue path remains future work; this conservative legacy hold does not complete it. Node queues keep their existing verification behavior, and the generic upload driver does not confirm or clean a merely accepted part. Qualification of native-member proof remains a separate release blocker; this guard does not resolve it.

The authenticated UPOS archive reader also rejects incomplete or malformed native-member lists before whole-list editing: the list must be an array, and every member must have a unique, nonempty string filename without surrounding whitespace. It never silently drops an invalid member and submits the remaining subset. A second authenticated endpoint may supply a complete valid replacement snapshot; if neither endpoint does, append stops without posting an edit. Structural validity is a safety prerequisite, not proof of freshness or source attribution, and cannot release the legacy hold above.

The 2026-11-30 safety increment passed 77 focused tests and a single-worker full gate of 6969 passed tests with 42 existing skips. It does not constitute successful production source-binding acceptance or deployment approval. Temporary biliup upload checkpoints are not durable final-submission receipts and must not be used as such.

This change does not automatically recover existing manual-review jobs, resubmit uncertain parts, change archive metadata, or authorize deployment. Existing manual jobs need a separate comparison of already-present parts before any recovery is attempted.
