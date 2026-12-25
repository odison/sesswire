# Sesswire Local Observation Implementation Plan

> Execute the approved local observation design in the current feature worktree, preserving all existing uncommitted work. No commit or publication is part of this task.

**Goal:** Provide one small read-only local web console and CLI over the same operator API.

**Architecture:** Keep adapter operations separate from operator inspection. Store supplies a bounded consistent read snapshot; the loopback server authenticates a separate observation token; web and CLI consume the same response. Persist a node ID locally without introducing a peer protocol.

**Tech Stack:** Node.js 24 ESM, node:sqlite, built-in HTTP, native browser HTML/CSS/JS, node:test.

## Task 1 — Snapshot and local identity

- [x] Add `Store.observe({sessionLimit,messageLimit,messageId})`, with validated bounds, read-only lease calculation, bounded detail attempts, global counts and truncation markers.
- [x] Add store tests covering a reply with persisted attempt evidence, an expired lease and unjoined session, bounded lists, a missing detail ID, and no runtime mutation.
- [x] Extract local path/token helpers into `src/runtime/config.js`; persist separate `console.token` and `node.id`; preserve existing adapter token behavior.
- [x] Run `node --test test/observation.test.js test/main.test.js`.

## Task 2 — HTTP boundary

- [x] Extend `src/transport/server.js` with observation-token-only POST `/v1/observe`, exact request schema, same-origin checks and public fixed static asset routes. Keep existing adapter routes and their Origin rejection.
- [x] Serve static files from an explicit map under `src/console/`, with no dynamic path resolution and restrictive browser headers.
- [x] Test observation/adapter token separation, denied foreign Origins and Host, schema bounds, static route restrictions and token absence in HTML.
- [x] Run `node --test test/observation-server.test.js test/server.test.js`.

## Task 3 — Clients

- [x] Implement `src/cli/index.js` status/sessions/messages/message/console, strict arguments, local endpoint validation, bounded HTTP timeout, JSON output and safe terminal text.
- [x] Implement `src/console/index.html`, `app.js`, `style.css`: session list, recent messages, selected message details and attempt evidence, precise status labels, 3-second polling, reconnect/error states and in-memory authentication.
- [x] Test CLI against a temporary running real HTTP service. Use the browser to validate the rendered console and exact-origin API.

## Task 4 — Evidence and documentation

- [x] Update README launch instructions, configuration, semantics, and current-state limitations. Link the design and distinguish native demo from protocol traffic.
- [x] Run `npm test`, browser checks, `git diff --check` and inspect changed files. Record exact counts and unresolved native limitations.
- [x] Separately complete or report the native Codex↔Claude demo using only fresh disposable sessions. Never describe a blocker or fake-host pass as a real product round trip.

### 2026-12-18 progress handoff

Local observation design, shared API, separate observer credential, persistent node ID, web console and CLI are implemented. `node --test` passed 67/67 on 2026-12-18; `git diff --check` returned zero. Browser checks on a temporary isolated service were reported passing for fragment removal, no persistent storage, safe literal XSS rendering, message/reply/attempt details, reply navigation, stale-content retention/recovery and non-overlapping polling. Mobile, logout and invalid-token browser checks were not completed because the delegated browser task hit a provider rate limit.

Native Codex↔Claude demo remains incomplete. The isolated router at `C:\Users\odison\AppData\Local\Sesswire\native-probe\formal-a7d2dea7-f94e-4e1f-a4c0-87c9df4b0ff5` had one Claude session and zero messages, deliveries or attempts in its latest evidence. Stop the exact disposable native processes and router before resuming; the delegated task ended with a provider rate limit. A native Claude tool-envelope fix has adapter tests, but no cross-product send or explicit reply is evidenced. Preserve provider and relay configuration. Cross-machine peer pairing remains future work.

### 2026-12-18 verified completion checkpoint

Local observation implementation, browser verification and reviews are complete. The final observation checkpoint passed 71/71 after the equal-timestamp ordering and demo shutdown regressions were added; independent focused review of observation passed 20/20. Mobile, logout, invalid-token, delayed response after logout, reload, fragment clearing and detail navigation passed browser checks. Windows reproduction instructions are in docs/operations/windows.md. Later local-recovery work has its own plan and verification.

Fresh native run formal-b3366bf8-daf1-4fcc-a82f-3d49be5e8a36: both native products joined; real Codex send to Claude yielded one persisted attempt and final accepted/native-submit-accepted at 2026-12-18T10:14:12.765Z. Claude displayed the plugin prompt. No explicit reply exists: provider continuation hit 502/503 and timeout. Both native products exited 0. The full round trip remains an unresolved environment-dependent acceptance item, not a passed result. See docs/archive/engineering-history/reports/2026-12-18-local-observation-verification.md. The demo-only resumed-stdin shutdown handle is fixed and covered by the 71st regression test; the temporary native processes and router are stopped. No peer protocol or CodeBuddy routing adapter was added in the observation phase.
