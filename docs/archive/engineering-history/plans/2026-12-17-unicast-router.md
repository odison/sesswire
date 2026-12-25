# Sesswire Durable Unicast Router Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local durable exact-shortcode send and explicit-reply path between native Codex CLI and Claude Code sessions on Windows.

**Architecture:** One loopback router owns a SQLite database and authenticates local adapter requests with a random installation token. Product adapters obtain native sender identity at each tool invocation; the router resolves it to a stable session address and fixes recipients transactionally. Adapter capabilities are enabled only after disposable native Windows verification: current evidence supports bounded idle ingress for Codex queue and Claude Code polling, while busy timing, resume, reconnect, and broader lifecycle behavior remain unverified. Unknown native outcomes are persisted and never blindly resent.

**Tech Stack:** Node.js 24 ESM, built-in `node:sqlite` (experimental in Node 24), built-in HTTP/MCP protocol code, Claude Code mod API, `node:test`.

### 2026-12-18 console and node direction

The user requested a local demonstration and visibility into connected sessions/message logs, then described future cross-machine decentralized routing. Current code has no human console/dashboard, no cross-machine peer transport, and no accepted native Codex↔Claude router round trip. The existing authenticated HTTP service exposes adapter operations, not an operator monitoring API. Do not present protocol/fake-host traffic as native agent delivery.

The user agreed to continue with a small read-only local web console for sessions, messages, replies and delivery attempts, plus a minimal CLI using the same observation API. Keep operator inspection separate from joined agent identity. Show adapter handoff/acceptance evidence accurately, without calling it model-read/completed. Reuse the same observation surface for the local demo; complete one disposable native Codex↔Claude explicit send/reply round trip before widening product scope. The earlier async UI preference question is superseded. Concrete design and implementation tracking are in `../specs/2026-12-18-local-observation-design.md` and `2026-12-18-local-observation.md`; this agreement is not an implementation or native-delivery claim.

Future direction only: one autonomous Sesswire node per machine, product adapters attach locally, and explicitly paired nodes exchange routed messages. No mandatory central server, shared global SQLite, or global leader is proposed. Preserve a durable node identity, scope shortcodes to a node, and separate stable session addresses from current node connections. Peer transport/authentication, directory visibility, cross-node acknowledgements and loop/duplicate handling require their own design and validation. Keep the current adapter/operator endpoint on loopback; do not expose its shared local bearer directly as a remote peer protocol. First cross-machine milestone should be a single explicitly paired node-to-node link; automatic discovery, NAT traversal and arbitrary multi-hop routing remain later work. This is a proposal, not an implemented or verified capability.

---

## Scope and file structure

This plan implements exact shortcode unicast, explicit join/leave, durable local acceptance, per-recipient delivery status, and reply-to-original-sender. Names, aliases, groups, auto-join, automatic product launch, cross-machine routing, message priority, task control, offline Codex resume, and hot attachment remain out of scope. A new `/clear` identity is separate and initially unjoined.

Create `src/core/store.js` for SQLite schema and transactions; `src/core/router.js` for addressing and message semantics; `src/transport/server.js` for bounded authenticated loopback HTTP; `src/transport/dispatcher.js` for persisted adapter attempts; `src/adapters/codex-mcp.js` for per-call MCP identity plus queue dispatch; `src/adapters/claude-code/` for per-call identity and polling; `src/runtime/main.js` for service startup and local configuration. Put core tests in `test/store.test.js`, `test/router.test.js`, `test/server.test.js`, and adapter tests under `test/adapters/`. Keep disposable protocol probes unchanged.

Use a required explicit non-secret namespace configured for each product storage space. Never infer it from cwd, provider, display name, or credentials. Native keys are `(product, namespace, nativeId)`. Allocate permanent random case-insensitive shortcodes and never reuse them. Codex identity comes from the raw MCP request `_meta.threadId`; CC identity comes from `$.session.id()` at each tool call. Never accept model-supplied `from`.

Persist sessions, runtime bindings/generations, messages, fixed recipients, and delivery attempts in one SQLite database. Commit message and recipient rows before reporting local acceptance. Persist an attempt before native handoff. After handoff begins, a lost response remains `unknown`; never retry blindly. A reply is permitted only from an actual recipient of the referenced message and targets the stored sender address.

### Task 0: Native feasibility gate

**Files:** Modify the native-interface verification report; do not edit the user’s global product configuration.

- [ ] On native Windows, verify actual per-call identity for disposable Codex and Claude Code sessions with explicitly configured namespaces.
- [ ] Verify idle Codex queue and Claude polling on exact current UUIDs, including model observation and two-session isolation. Interpret Codex exit 0 as queue acceptance only; separately observe eventual model output. Do not label its receipt as immediate or active-turn delivery.
- [ ] Verify the installed CC mod’s native `/clear` identity transition and ingress under the current relay. Verify resume/reconnect before claiming continuity; until then, a changed/unverified identity is a new unjoined address.
- [ ] Keep existing relay/provider/profile settings unchanged. Any optional setup must be additive and preserve unrelated Codex MCP and CC mod entries; record a before/after configuration diff with secrets redacted.
- [ ] Run native Windows path, `codex` child-process spawn, Node 24 SQLite WAL/reopen, and CC mod/hook load checks. If a transport prerequisite fails, document it and leave that adapter capability disabled; do not substitute fake-host evidence for native ingress.

### Task 1: SQLite store

**Files:** Create `src/core/store.js`, `test/store.test.js`.

- [ ] Create versioned SQLite schema for sessions, immutable shortcode allocations, runtime bindings/generations, messages, fixed recipients, and delivery attempts. Enable WAL and foreign keys; use prepared statements and transactions.
- [ ] Implement observed-session registration, explicit join/leave, atomic message-plus-recipient creation, attempt start, native result recording, and status reads.
- [ ] Test case-insensitive unique/nonreused shortcodes; fixed recipients; request-ID same-content idempotency and changed-content rejection; attempt durability across close/reopen; and no silent pending reset after a begun attempt.
- [ ] Run `node --test test/store.test.js`; require all assertions to pass.

### Task 2: Router semantics

**Files:** Create `src/core/router.js`, `test/router.test.js`.

- [ ] Resolve exact shortcode only. Reject unknown or unjoined targets; never fall back to name search or expand scope.
- [ ] Require the caller’s registered joined session for send/reply. Sender identity is adapter context, never request input.
- [ ] Freeze the one recipient address in the message transaction.
- [ ] Allow reply only from an actual recipient of the referenced message, routing it to the stored original sender even if that sender later leaves.
- [ ] Test target rejection, fixed recipients, idempotency, unauthorized reply, and correct authorized reply routing.
- [ ] Run `node --test test/router.test.js`; require all assertions to pass.

### Task 3: Shared local transport and delivery state

**Files:** Create `src/transport/server.js`, `src/transport/dispatcher.js`, `test/server.test.js`.

- [ ] Bind only to `127.0.0.1`; require a generated bearer token. Reject wrong Host, Origin, token, route, method, content type, oversized bodies, unknown fields, and invalid IDs. Never log bodies or auth headers.
- [ ] Expose adapter operations for observed binding, join/leave, send/reply/status, one-recipient poll, and result recording tied to exact attempt and binding generation.
- [ ] Persist attempt and binding generation before returning a CC poll item or starting `codex queue`. Hand off once; retry only when the adapter proves dispatch did not begin.
- [ ] Ensure stale disconnect/result events cannot invalidate a newer binding or settle another attempt.
- [ ] Test restart before dispatch, restart after handoff, duplicate poll, lost response, and stale generation.
- [ ] Run `node --test test/server.test.js`; require state and no-duplicate assertions to pass.

### Task 4: Codex MCP adapter

**Files:** Create `src/adapters/codex-mcp.js`, `test/adapters/codex-mcp.test.js`.

- [ ] Read raw JSON-RPC envelopes before schema normalization; use root or params `_meta.threadId`, rejecting conflicts or missing/invalid identity. Require configured namespace.
- [ ] Expose join, leave, exact-shortcode lookup, send, reply, and status tools. Tool schemas have no sender field. Generate one request ID per tool call and reuse it for safe local HTTP retries.
- [ ] Deliver to the frozen native thread with one `codex queue --thread <threadId> --message <rendered message>` call. Exit 0 means native queue acceptance. Nonzero/lost response after process spawn is unknown and never triggers an automatic second queue.
- [ ] Test conflicting metadata, same-cwd distinct threads, exact queue target, sender attribution, and no resend after uncertain spawn.
- [ ] Run `node --test test/adapters/codex-mcp.test.js`.

### Task 5: Claude Code mod adapter

**Files:** Create `src/adapters/claude-code/.claude-plugin/plugin.json`, `hooks/hooks.json`, `hooks/register.js`, `test/adapters/claude-mod.test.js`.

- [ ] Fetch actual `$.session.id()` at every tool call; use the configured namespace. Register join, leave, lookup, send, reply, and status against the shared router.
- [ ] Poll only the current native session with single-flight protection. Immediately before `$.prompt.submit({text})`, re-read the native ID and verify target and binding generation still match.
- [ ] Keep default submission behavior; do not use `wait:false`, `asUser`, priority, abort, or scheduling. Persist accepted/dropped/unknown. A lost result is unknown and is never resent.
- [ ] Treat `/clear` as a new unjoined native identity with no inherited join or pending recipients.
- [ ] Fake-host test identity changes, one-handoff, accepted/dropped/unknown, and tool schemas.
- [ ] Run `node --test test/adapters/claude-mod.test.js`.

### Task 6: Local startup, documentation, and native round trip

**Files:** Create `src/runtime/main.js`; update `README.md`; link this plan from the probe README.

- [ ] Generate installation token locally and keep token/database under `%LOCALAPPDATA%\\Sesswire`. Require explicit product namespaces. Do not read, copy, display, or modify provider credentials. Preserve existing relay/provider/profile values and unrelated MCP/mod entries; setup changes must be additive and verified by a redacted before/after diff.
- [ ] Document service startup/shutdown, shared loopback endpoint/token, Codex MCP and CC mod configuration, explicit join, shortcode, send, reply, and status. State Node 24 and experimental SQLite dependency.
- [ ] Run `node --test`, syntax checks for new source files, and `git diff --check`.
- [ ] On native Windows, use disposable sessions and existing relay profiles to verify Codex→CC plus explicit CC reply, then CC→Codex plus explicit Codex reply. Check sender shortcode, original-message correlation, cross-session isolation, and persisted status across router restart. Separately record busy delivery, `/clear`, resume/reconnect, and offline behavior; do not infer one from another. Clean up only test services/sessions.
- [ ] Append actual evidence and limits to the native-interface report. Claim a round trip only after both messages and both explicit replies are observed.

## Completion checklist

### 2026-12-17 implementation checkpoint

- [x] Tasks 1–3 implemented: durable Store, exact-shortcode routing/reply, authenticated loopback transport, persisted attempts and binding leases.
- [x] Tasks 4–5 implemented with fake-host tests: Codex queue adapter and Claude polling mod, independent precise heartbeat, bounded queue observation, end/clear cleanup and stale-runtime fencing. Explicit calls can reconnect; background cannot reclaim a known lost binding.
- [x] Startup and documentation implemented; existing provider/authentication/global product configuration preserved.
- [x] Root independent `npm test`: 49 pass, 0 fail, exit 0 after product migration and Claude lifecycle fixes. Codex subset 8/8; CodeBuddy ACP protocol smoke separately 3/3 at this checkpoint.
- [x] Claude plugin validation success=true, exit 0; author warning and directory LICENSE/icon findings remain. This is local loading validation, not directory publication approval.
- [x] Static product registry now includes candidate CodeBuddy identity; schema v2 migration preserves v1 addresses, shortcodes, join/binding state, messages, fixed recipients and attempts, including unknown. Three-product HTTP protocol ring covered by tests.
- [ ] Real Codex→Claude plus explicit reply and Claude→Codex plus explicit reply remain unverified. No round-trip completion claim.
- [ ] CodeBuddy first ACP initialize timed out; that attempt obtained no native ID or model call. Subsequent direct IPC exact-workspace readiness, fresh-root Read Hook identity and a separate MCP ping/Hook/native ID/assistant ACK experiment passed (checkpoints below). General conversation/runtime mapping and production communication-tool integration remain pending. No production adapter yet. See CodeBuddy interface report.
- [ ] Resume/reconnect (including Claude same-UUID tombstone), busy timing, offline recovery, hot attachment and native crash/process-tree cleanup need their own evidence. Single-router database exclusivity is not implemented.
- [x] Final probe review findings resolved: EPIPE/read/write close errors handled and regression covered; unsafe native launch removed. Entry point records a readiness-gate failure with zero native processes until exact-workspace readiness is proven. Final scoped smoke 5/5; native retry remains blocked.

The original task steps below/above are the acceptance specification; this checkpoint separates implemented local behavior from outstanding native acceptance.

### CodeBuddy exact attachment checkpoint

The installed IDE CLI does not expose its internal `launchIde: false` option. Its `--acp <cwd>` path can launch another window when endpoint discovery fails. Keep that probe entry point disabled. Add a separate experimental, read-only local IPC probe before attempting conversation creation:

- [x] Discover only an exact canonical workspace in the local IDE endpoint registry; require one live PID and a local CodeBuddy named pipe. Reject ambiguity without choosing the most recent window.
- [x] Connect directly without starting a product process, send `bridge/initialize` once, and verify the returned workspace folder again. Do not list, load, create, attach to, or prompt a conversation.
- [x] Keep the local IPC capability token in memory only. Bound discovery, file/frame sizes and the handshake, redact native errors, and close only the probe's connection.
- [x] Exercise rejection, timeout, stream failure and no-retry behavior with fake endpoints, then independently review the implementation before a disposable native test.
- [x] Record native exact-workspace attachment separately from model delivery and from a finished CodeBuddy adapter. A missing endpoint remains a failed capability check, with no automatic product launch or fallback.
- [ ] Verify a native per-call sender identity and an additive, session-scoped tool-loading path before enabling CodeBuddy sends. MCP support or a process environment alone does not prove this identity.

### CodeBuddy fresh root-session identity checkpoint

The installed no-prompt terminal `conversation/create {}` path explicitly creates a Harness session first and enforces `conversationId === runtimeSessionId`. This permits a scoped verification for newly created root conversations; it does not expose the general historical conversation/runtime mapping. Keep the product core unchanged.

- [x] Trace the complete installed no-prompt create chain, canonical workspace cwd, and per-call traditional Hook session ID source. Record version-scoped source references in the CodeBuddy interface report.
- [x] Add a separate experimental create-only probe: exact-workspace initialize on the same owned connection, one prompt-free create, bounded frames/time, sanitized results and unknown after an uncertain create. Never list/choose an existing conversation or retry an ambiguous creation.
- [x] Review and independently test the probe, then record one real no-prompt creation separately from model delivery and Hook identity. Probe-owned launch count does not cover the IDE's internal runtime startup. Root and reviewer smoke 14/14 after deterministic timeout-test fix; native create passed at 2026-12-17T23:49:51.541Z–23:49:51.996Z, evidence `codebuddy-session-269d10ba-61fe-43b0-9e8d-00651553232f`.
- [x] Implement the disposable `codebuddy-hook.mjs` recorder and `codebuddy-identity.mjs` orchestrator. The bounded `PostToolUse`/`Read` recorder requires the exact fresh root ID and canonical marker path, persists only `{sessionId, toolUseId}`, and emits its `updatedToolOutput` ACK only after closing the observation file. The ACK is absent from the prompt and marker. The orchestrator accepts no caller-provided ID, creates a new prompt-free root, and submits one fixed Read prompt to that root using native `intent: queue`.
- [x] Require the exact conversation/subscription's native Read `toolUseId`, matching Hook session/tool-use IDs, assistant-text ACK and observed running→idle together. Wait for settlement before reading the Hook observation to avoid a partial-write race. Preserve native queue scheduling; do not retry, cancel, or change provider/credentials/global configuration. Remove only the unchanged generated settings file, before the prompt is attempted or after settlement; keep it when outcome is unknown and the turn remains unsettled. Local results: Hook 13 pass/1 Windows file-symlink privilege skip, identity observation 10 pass, fake transport 6 pass, core 49 pass.
- [x] Run one native disposable identity experiment and preserve its separate evidence: `2026-12-18T01:14:08.043Z`–`01:14:29.723Z`, fresh root `d86660e5-08e6-4696-a9f8-d5ba2e8357ad`, evidence `codebuddy-identity-3107cbbc-1e71-40a5-aa49-2c0babdf7450/evidence.json`. The orchestrator created this different root itself; the earlier create-only ID `cfd8859b-ae1d-480e-b827-40dcd2810e65` was not reused. Result: verified, matching native/Hook tool identity, assistant ACK, native accepted, running→idle and generated settings removal; no existing sessions read or product launcher invoked. Independent review approved the partial-write fix and reran identity 10/10 plus transport 6/6. This verifies only the tested new-root Hook path; production adapter, MCP communication-tool loading and routing send/reply remain pending.
- [ ] Enable a CodeBuddy routing adapter only after the per-call sender and exact native delivery paths are both verified.

### CodeBuddy static MCP preparation checkpoint

Installed-source review shows two independent project MCP gates: a trusted workspace and approval for the exact project path/server name/configuration fingerprint. Unknown trusted project configurations remain pending. The source supports a one-time in-memory approval; writing `.mcp.json` alone does not load an approved tool. Project file changes use a 500 ms watcher debounce, with no confirmed 60-second MCP cache gate. Source references and offsets are in the CodeBuddy interface report.

- [x] Record the project MCP gate rationale separately from the successful fresh-root Read Hook result. The public conversation bridge has no MCP-approval method; do not edit approval storage or substitute global configuration.
- [x] Implement `codebuddy-mcp-ping.mjs`, `codebuddy-mcp-prepare.mjs` and both `-smoke.mjs` files. Preparation-only scope: a unique alphanumeric project server in the exact disposable workspace's `.mcp.json`, a Node-builtins ping returning the raw run marker, bounded fixed errors, refusal of existing/invalid configuration, exclusive file creation and exact unchanged generated-config cleanup. CLI: `--prepare <workspace>`, `--status <runRoot>`, `--cleanup <runRoot>`. No Hook/session/model actions, env, autoApprove, global/provider changes or network requests.
- [x] Root and specification reviewer independently passed the new 23 tests: 21 pass, 0 fail, 2 Windows file-symlink privilege skips. All four syntax checks pass; fresh core tests 49/49. Specification review passed.
- [x] Bound evidence claims: prepare reports only `serverStartInvoked: false`, because the native host may react to the project file watcher. Status uses `readinessMeaning: server-initialize-and-tools-list-requests-seen-only`; this records requests observed by the server, not response delivery, liveness, session identity or model visibility. The static probe has no native per-call identity.
- [x] Fix the quality review P2 output-failure hang with open stdin or a held write callback. Root inspected the changed server code and reran the combined 26 tests: 24 pass, 0 fail, 2 Windows file-symlink privilege skips; core 49/49; all four Node syntax checks and `git diff --check` exit 0. Preserve the earlier REQUEST CHANGES finding and initial 23-test evidence in the report.
- [x] Complete final independent transport review: PASS; standalone ping smoke 14 tests, 13 pass, 1 expected Windows file-symlink skip, 0 fail.
- [x] Perform one real configuration preparation in the existing disposable workspace; exact run/server/tool details are in the CodeBuddy report. At that preparation checkpoint, status showed the generated config unchanged and readiness false; targeted logs recorded state=pending at the project approval gate and connection not started. No prompt or model call was made. The later approval/readiness result is recorded below; preparation alone did not prove native MCP loading.
- [x] Satisfy the exact project-server native approval gate. Following the failed Computer Use native pipe attempt, the user approved through the product UI; logs confirm actual mode=always (persistent project trust), connection complete and one tool fetched. Fresh status of the same runRoot is configuration unchanged/readinessVerified true. Preserve the earlier pending/connection-not-started events as history; readiness means only initialize/tools/list requests seen on one connection, not ping/model identity.
- [x] Document the corrected native approval route: exact test project → Ctrl+Shift+P → MCP 市场 → 我的 MCP → match the generated `.mcp.json` server. Follow native workspace-trust prompts. Recommend one-time approval for experiments (may require reapproval after restart); configuration fingerprint changes need reapproval. Do not treat the random probe name as fixed install configuration or bypass the approval store. User feedback and exact logs support approval; rendered UI labels were not all visually inspected.
- [x] Record one native static MCP invocation separately: new root `1137f74e-79cc-4fc5-a95a-bdf91dfeb41b`, accepted, exact ping/marker observed, independent assistant raw-output ACK and running→idle. Original outcome remains unverified because an additional ToolSearch call violated the predeclared no-extra-tools condition; read-only inspection of this owned test root confirmed the search targeted only the exact ping. Preserve evidence without retrying or relabeling the whole experiment PASS. See CodeBuddy report.
- [x] Predeclare a separate invocation allowing at most one exact-target ToolSearch plus one ping and verify the fresh-root MCP PostToolUse Hook identity. Native run 2026-12-18T05:40:58.342Z–05:41:12.787Z passed: root bb052a6e-b4ba-4ede-a3e4-9f8a15524f4c, matching native/Hook tool ID, independent assistant Hook ACK, running→idle, zero unexpected tools, temporary settings removed. Evidence is identity-evidence.json and identity-hook-observation.json in the existing MCP runRoot. Prior static unverified evidence remains unchanged. Local combined Hook smoke 19 pass/1 Windows symlink privilege skip; core 49/49. Final delegated review was unavailable, not approved.
- [ ] Build communication tools so sender authority comes from the native Hook boundary, or verify a reliable correlation before producing router side effects. The static shared MCP server still lacks native per-call identity; model-supplied sender, PID and environment do not establish it. Verify exact ingress and router send/reply before enabling the production adapter; keep historical/child sessions and lifecycle outside the verified fresh-root scope.

Root verification: attach smoke 17 pass, 0 fail, 1 skip (Windows file symlink privilege; junction rejection and real Windows fake-server named pipe exercised); ACP smoke 5/5; core `npm test` 49/49; new probe syntax checks pass. Native read-only attachment of the prior disposable workspace passed at `2026-12-17T16:11:57.710Z`–`16:11:57.740Z`, evidence under `codebuddy-attach-6787dd39-a987-49ca-b21a-a7abaa76b0b5`. That attachment started no product process or model. The subsequent new-root Hook result above does not establish CodeBuddy routing sends, general identity mapping or full cross-product round trips.

- [ ] Identity always uses `(product, namespace, nativeId)`; cwd/provider/name never substitutes for identity.
- [ ] Unknown after native handoff cannot be automatically resent.
- [ ] Durable local acceptance is distinguished from native queue acceptance and model observation.
- [ ] No scheduling or control semantics have entered the router.
- [ ] All tests and both native product round trips have fresh recorded evidence.
