# Desktop LAN Pairing Invite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let users pair LAN routers from the web manager by copying an expiring invite text, while preserving two-sided approval, opt-in session sharing, and the existing CLI flow.

**Architecture:** Keep the current network service and TLS pairing protocol. Add optional expected peer identity fields to the existing `pair` request, use the TLS channel's existing identity pinning, and add a small browser-safe codec for a versioned invite payload. The network page creates, copies, pastes, and validates the invite before submitting the normal pairing request.

**Tech Stack:** Node.js 24, built-in `node:test`, browser JavaScript modules, existing HTTP network management API, TLS mutual identity verification.

## Global Constraints

- The web network manager is the primary pairing path. Existing `npm run network` commands and their documentation remain available.
- Each side must explicitly verify and approve the other side's node ID and full public key fingerprint.
- Pairing does not automatically publish current or future session cards.
- Invite text contains only version, endpoint, node ID, fingerprint, and expiry. It contains no admin token, router token, session card, or conversation data.
- The endpoint remains a direct LAN connection. Existing RFC1918 and loopback validation stays in force.

---

### Task 1: Pin the expected peer identity on invite-based pairing

**Files:**
- Modify: `src/network/service.js`
- Test: `test/integration/network.test.js`

**Interfaces:**
- Existing CLI callers continue sending `{ host, port }`.
- Web invite callers may send `{ host, port, expectedNodeId, expectedFingerprint }`.
- The service passes the optional identity to `channel.request(endpoint, frame, expected)` so a TLS peer mismatch fails before a pending request is created.

- [x] **Step 1: Write a failing integration test**

Add this test to `test/integration/network.test.js`:

```js
test('pairing invite pins the expected TLS peer before creating a request', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  const endpoint = await b.run('enable', await available())
  await b.run('invite')

  const mismatch = await a.run('pair', {
    host: endpoint.host, port: endpoint.port,
    expectedNodeId: randomUUID(), expectedFingerprint: endpoint.fingerprint
  }, 409)
  assert.equal(mismatch.error, 'peer-identity-mismatch')
  assert.deepEqual((await a.run('status')).pending, [])
  assert.deepEqual((await b.run('status')).pending, [])

  const sent = await a.run('pair', {
    host: endpoint.host, port: endpoint.port,
    expectedNodeId: b.app.nodeId, expectedFingerprint: endpoint.fingerprint
  })
  assert.equal(sent.pending[0].nodeId, b.app.nodeId)
  assert.equal(sent.pending[0].fingerprint, endpoint.fingerprint)
  assert.equal((await b.run('status')).pending[0].nodeId, a.app.nodeId)
})
```

- [x] **Step 2: Run the targeted test and verify the expected failure**

Run `node --test test/integration/network.test.js`. The mismatch assertion must fail because the service currently ignores expected identity fields as invalid request fields.

- [x] **Step 3: Add strict optional identity validation and pin the TLS peer**

Accept exactly either `{ host, port }` or `{ host, port, expectedNodeId, expectedFingerprint }`. Validate the node ID with the existing UUID rule and the fingerprint as 32 colon-separated uppercase hexadecimal byte pairs. Pass the expected identity to `this.#channel.request`. Keep the old CLI request shape unchanged.

- [x] **Step 4: Re-run the network integration tests**

Run `node --test test/integration/network.test.js`. The new pinned-identity case and the existing unpinned CLI/service pairing cases must pass.

- [x] **Step 5: Commit the tested service change**

Run `git status --short`, inspect `git diff` and `git diff --cached`, stage only `src/network/service.js` and `test/integration/network.test.js`, then commit with `feat: pin LAN pairing invites to peer identity`.

### Task 2: Add a versioned invite text codec

**Files:**
- Create: `src/console/pairing-invite.js`
- Test: `test/network/pairing-invite.test.js`

**Interfaces:**
- `createPairingInvite({ host, port, nodeId, fingerprint, expiresAt })` returns a `SESSWIRE-PAIR/1` text payload.
- `parsePairingInvite(text, now = Date.now())` returns `{ host, port, nodeId, fingerprint, expiresAt }` or throws an error with code `invalid-invite` or `invite-expired`.

- [x] **Step 1: Write codec tests first**

Create `test/network/pairing-invite.test.js` with a valid fixture and tests that assert:

```js
const text = createPairingInvite(validInvite)
assert.match(text, /^SESSWIRE-PAIR\/1\n/)
assert.deepEqual(parsePairingInvite(text, now), validInvite)
assert.deepEqual(Object.keys(JSON.parse(text.split('\n')[1])).sort(),
  ['expiresAt', 'fingerprint', 'host', 'nodeId', 'port', 'version'])
```

Add independent rejection cases for invalid prefix, malformed JSON, extra or missing fields, unsupported version, malformed or public IPv4 endpoint, port outside 1024–65535, invalid node ID, invalid fingerprint, malformed expiry, input over 4096 characters, and expiry at or before `now`. For malformed content assert `error.code === 'invalid-invite'`; for expired content assert `error.code === 'invite-expired'`.

- [x] **Step 2: Run the codec test and verify the expected failure**

Run `node --test test/network/pairing-invite.test.js`. It must fail because the codec module does not exist.

- [x] **Step 3: Implement the minimal browser-safe codec**

Serialize one JSON object after the `SESSWIRE-PAIR/1` header. Enforce a 4096-character input cap, exact versioned fields, a private IPv4 or `127.0.0.1` endpoint, port 1024–65535, a UUID node ID, the canonical SHA-256 fingerprint format, and a valid future ISO expiry. Do not read or add credentials.

- [x] **Step 4: Run codec tests**

Run `node --test test/network/pairing-invite.test.js`. All codec cases must pass.

- [x] **Step 5: Commit the codec and tests**

Check the worktree and staged diff, stage only the codec and test, then commit with `feat: add versioned LAN pairing invite text`.

### Task 3: Integrate copy and paste into the web manager and update docs

**Files:**
- Modify: `src/console/network.html`
- Modify: `src/console/network.js`
- Modify: `src/console/network.css`
- Modify: `src/transport/server.js`
- Modify: `test/integration/network.test.js`
- Modify: `README.md`
- Modify: `README.zh-CN.md`
- Modify: `docs/operations/network.md`

**Interfaces:**
- `network.js` imports the codec from `/console/pairing-invite.js`.
- Generating an invite calls existing `POST /v1/network/invite`, builds the payload from the returned local status and makes the text selectable and copyable.
- Importing an invite validates it, fills endpoint and expected identity, then calls the existing `pair` action with both expected identity fields.

- [x] **Step 1: Add failing page and API asset assertions**

Extend the `network management guides users to direct agent sends and explains saved LAN settings` test in `test/integration/network.test.js` with assertions for `id="invite-create"`, `id="invite-text"`, `id="invite-copy"`, `id="invite-import-text"`, and `id="invite-import"`. Fetch `/console/pairing-invite.js`, assert status 200 and JavaScript content type, and assert the HTML loads `/console/network.js` as a module.

- [x] **Step 2: Run the targeted page test and verify the expected failure**

Run `node --test test/integration/network.test.js`. The new invite controls and asset route assertions must fail.

- [x] **Step 3: Add accessible browser controls and module serving**

Add a button to open the one-use invitation and generate the text, a read-only invite textarea with a copy action and manual-select fallback, and a paste textarea with an explicit import action. Add the helper asset to `consoleAssets`, load `network.js` as a module, preserve the existing read-only dashboard and admin-token gate, and keep API operations same-origin.

- [x] **Step 4: Wire invite creation, import, and expected-identity pairing**

After `invite` returns status, construct the invite from the local address, node ID, fingerprint, and `inviteUntil`. On import, show separate Chinese feedback for malformed and expired text, preview the address and identity, and parse the current text again on submission to pin the identity without sharing fields with the manual form. Map `peer-identity-mismatch` to a message asking the user to recheck the peer and copy its invite again. Keep manually entered `{ host, port }` pairing available. If `navigator.clipboard.writeText` rejects, keep the invite visible, select it, and tell the user to copy it manually.

- [x] **Step 5: Update English, Chinese, and LAN operation guidance**

Describe the web flow first, the one-use text handoff and two-sided identity checks, explicit post-pair sharing, and retain the CLI pairing section with its installed-directory guidance. Keep LAN address restrictions clear and omit any claim that pairing publishes all sessions.

- [x] **Step 6: Run the targeted test set**

Run `node --test test/network/pairing-invite.test.js test/integration/network.test.js`. Verify malformed, expired, and identity-mismatch invites produce visible errors and never create a trusted peer.

- [x] **Step 7: Run the full suite and review the final diff**

Run `npm test`. Expected result is zero failures. Review all changed files and `git diff --check`; verify no installer, product configuration, live router, credential, or CLI pairing behavior changed.

- [x] **Step 8: Commit the completed web flow**

Stage only the listed page, server, test, and documentation files, then commit with `feat: add web LAN pairing invite flow`.
