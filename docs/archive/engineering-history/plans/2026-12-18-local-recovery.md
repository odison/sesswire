# Local Recovery Implementation Plan

> **For agentic workers:** Use subagent-driven-development for isolated adapter and supervisor changes; the root integrates the protocol and reviews the complete result.

**Goal:** Automatically recover the local router and adapter connections without duplicating uncertain native submissions.

**Architecture:** SQLite remains the durable authority. Add prepared/started handoffs and idempotent results, reconnect live adapters, and provide an optional owned-process supervisor with exclusive data-directory ownership.

**Tech Stack:** Node.js 24, built-in SQLite, node:test, loopback HTTP, Windows.

No commits or product/provider configuration changes in this dirty working tree.

## Task 1: Durable handoff protocol

Files: `src/core/store.js`, `src/transport/dispatcher.js`, `src/transport/server.js`, `test/recovery.test.js`.

- [x] Explicit FULL synchronization and additive schema migration for durable claim records.
- [x] Implement claim keyed by recipient/runtime/requestId, replay exact prepared/started attempt, and reject stale ownership.
- [x] Implement fenced idempotent start; only prepared handoffs whose membership was revoked or binding has expired or changed can return to pending.
- [x] Make identical final results idempotent, reject contradictory results, preserve legacy poll behavior.
- [x] Correct dispatchOne attemptId mapping and classify storage availability failures.
- [x] Run `node --test test/recovery.test.js test/store.test.js test/server.test.js test/products.test.js`. Cover persisted reopen, lost responses, stale starts and unknown after started.

## Task 2: Product adapters

Files: `src/adapters/codex-mcp.js`, `src/adapters/claude-code/hooks/register.js`, their tests.

- [x] Background reobserve only live proven identities after binding expiry; retain local end/clear protections and server join choice.
- [x] Use claim/start/result, retain stable claim IDs across transport failures, hold one handoff state per native session.
- [x] Retry exact start/result requests, never re-invoke a native submit after it has started.
- [x] Run each adapter test file. Inject router outage beyond lease, dropped claim/start/result responses, and ending/clear races.

## Task 3: Owned router process recovery

Files: `src/runtime/instance-lock.js`, `src/runtime/main.js`, `src/runtime/supervisor.js`, `test/supervisor.test.js`, `test/main.test.js`. Root supplies authenticated `/v1/health` with empty JSON request.

- [x] Hold exclusive lock connection throughout router lifetime; release after server/store close, including startup errors.
- [x] Supervisor creates only its router child, probes health with dedicated adapter token, backs off after exit/unresponsiveness, and stops without restart.
- [x] Support bounded graceful IPC shutdown for owned child; kill only this child on deadline.
- [x] Test actual disposable child crash/restart, hung child detection, lock exclusion/recovery and normal shutdown.

## Task 4: Review and operator documentation

Files: `README.md`, `docs/operations/windows.md`, previous observation report/plan, new recovery report.

- [x] Synchronize prior 71-test observation checkpoint and demo shutdown fix.
- [x] Explain supervisor command, storage scope, unknown boundary and remaining native/machine-level acceptance.
- [ ] Independent specification review, then quality review. Final recheck of the fixed review findings is pending; implementation and 121-test checkpoint are recorded in the recovery report.
- [x] Fresh `npm test` and `git diff --check`; record actual test totals and limitations.

2026-12-20 checkpoint: full `npm test` passed 121/121 before the final static unknown explanation and documentation edits. Final verification and reviewer recheck follow; see `docs/archive/engineering-history/reports/2026-12-20-local-recovery-verification.md`.
