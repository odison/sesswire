# Logical Addressing Implementation Plan

> **For agentic workers:** Use the agreed design in `../specs/2026-12-22-logical-addressing-design.md` and execute the steps below with review checkpoints. User has already approved implementation.

**Goal:** Send directly to scoped logical names and explicit groups with durable, immutable acceptance and safe leave semantics.

**Architecture:** Keep directory ownership separate from adapter identity. Resolve and persist all recipients and idempotency outcomes in the router SQLite transaction, retaining existing runtime handoff fencing.

**Tech Stack:** Node 24 ESM, node:sqlite, node:test, local HTTP and PowerShell CLI.

---

### Task 1: Target rules and directory

Files: create `src/core/addressing.js`, `src/core/directory.js`, `test/directory.test.js`.

- [ ] Test NFKC names, exact shortcodes, explicit `scope/name`, unknown and unauthorized scope equivalence.
- [ ] Implement `normalizePart(value)`, `parseTarget(value)`, `canonicalTarget(parsed)`, `RoutingError(status, code)`.
- [ ] Implement `Directory(db, now)` with `setScope({scope,expectedVersion,members,defaults})`, `showScope({scope})`, `setName({scope,name,expectedVersion,mode,targets})`, `deleteName({scope,name,expectedVersion})`, `resolve(senderAddress, parsedTarget)`. All mutate inside the Store transaction.
- [ ] Test competing version writes, delete/recreate versions, group deduplication and members/default isolation with `node --test test/directory.test.js`.

### Task 2: Atomic routing and leave

Files: modify `src/core/store.js`, `src/core/router.js`; create `test/logical-routing.test.js`; adjust `test/store.test.js`, `test/router.test.js`, `test/recovery.test.js`, `test/products.test.js`.

- [ ] Add schema v4 additive directory, resolution and idempotency tables. Migrate v1/v2/v3 without changing stable identity or attempt state.
- [ ] Store canonical SHA-256 digest and immutable success/error outcome for 30 days; transaction failures roll back all writes.
- [ ] Resolve only after looking up the idempotency key, insert all delivery rows atomically, return counts and resolution.
- [ ] Exercise reassignment and partial group failure: `send({senderAddress:a.address,target:'总负责人',body:'报告',requestId})`, remap name, retry and assert the first recipient remains fixed.
- [ ] Cancel pending/prepared on explicit leave; preserve offline recovery and late started results. Deny replies to exited original senders and deny skipped group members history access.
- [ ] Run `node --test test/logical-routing.test.js test/router.test.js test/store.test.js test/recovery.test.js test/products.test.js`.

### Task 3: Local management and adapters

Files: modify `src/runtime/config.js`, `src/runtime/main.js`, `src/transport/server.js`, `src/cli/index.js`, `src/adapters/`; create `test/management.test.js`; extend adapter tests.

- [ ] Create distinct admin.token, reject credential overlap, restrict `/v1/admin/*` to that credential.
- [ ] Add scope set/show, name set/delete commands with expectedVersion and JSON responses; keep observation read only.
- [ ] Return actual routing counts/errors from send/reply HTTP endpoints. Preserve the exact-key input contract.
- [ ] Widen Codex, Claude and Qoder send target schemas and descriptions to scoped names/groups; preserve receipt evidence.
- [ ] Run `node --test test/management.test.js test/adapters/*.test.js test/server.test.js test/cli.test.js test/main.test.js`.

### Task 4: Review, documentation and isolated acceptance

Files: update `docs/operations/windows.md`, `README.md`; create a verification report.

- [ ] Review implementation against scope ownership, transaction boundaries, idempotency ordering, handoff recovery and group participant rules.
- [ ] Run `npm test`, read full results, fix regressions and rerun affected checks.
- [ ] Demonstrate role reassignment and partial group failure using an isolated database and ephemeral port.
- [ ] Record exact PowerShell management commands, receipt examples, deployment limits and full test result in documentation.
- [ ] Keep all unrelated existing work and the live demo instance untouched; leave reviewed working files for the user, without blanket staging or resetting.
