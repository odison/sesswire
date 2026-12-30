# Sesswire Protocol and State Contract

This document describes the smallest behavior another implementation must preserve to be Sesswire-compatible. The transport can be HTTP, a local socket, an embedded library, or another mechanism. MCP is an adapter transport, not the core protocol.

## Participants and identifiers

A session is identified by `(product, namespace, nativeId)`. The router maps that tuple to a stable internal address and allocates a five-character shortcode such as `@ABCDE`.

The following values have different lifetimes:

- **stable address**: persists across process restarts;
- **shortcode**: persists with the stable address;
- **runtime binding**: identifies the current adapter process;
- **generation**: changes when a new runtime attaches;
- **online lease**: expires when heartbeats stop;
- **joined flag**: controls whether the address may send and receive.

The router allocates the short code on first observation. A reconnect, a router restart, or a `leave` followed by `join` keeps it as long as the database and `(product, namespace, nativeId)` are the same. Reopening a project or signing into the same account does not identify a session. A new native ID gets a separate address and short code.

## Operations

An adapter or management client needs these logical operations:

| Operation | Purpose | Changes routing state |
| --- | --- | --- |
| `identity` / `observe` | Resolve native identity to a stable address and shortcode | Creates or refreshes a binding |
| `resume` | Reconnect an existing member | Acquires or refreshes a binding only if already joined |
| `rename` / `transfer_nickname` | Set, clear or transfer a local nickname | Changes the nickname holder |
| `join` | Enable send and receive for the current stable address | Explicit join clears a previous exit. Automatic join respects it. |
| `leave` | Completely leave Sesswire under that address | Records the exit, sets `joined=false` and cancels uncommitted deliveries |
| `directory` / `sessions` | List joined sessions or inspect an exact shortcode | No |
| `send` | Send to a shortcode, nickname or logical target | Creates a message and deliveries |
| `reply` | Send to the original sender of a message | Creates a message and deliveries |
| `status` | Read a message and its delivery records | No |

The reference HTTP implementation exposes these routes under `/v1/session/*`, `/v1/sessions/list`, and `/v1/message/*`. The adapter-specific handoff routes are described in [adapter-contract.md](adapter-contract.md).

## Membership and automatic joining

Session responses expose `joined` and `left` separately from the runtime lease (`online`).

`POST /v1/session/resume` takes exactly `product`, `namespace`, `nativeId` and `runtimeId`. It checks membership and binds in one transaction. An unknown, unjoined or deliberately exited session returns HTTP 200 with `{"session":null}` and acquires no identity or binding. A member bound to a different live runtime returns HTTP 409 `active-runtime-binding`. On success the response contains the same session fields as an observation. Older routers return HTTP 404. Never fall back to an unconditional observation or join for a resume request.

| `joined` | `left` | Adapter behavior when automatic joining is enabled |
| --- | --- | --- |
| false | false | Request an automatic join |
| true | false | Resume delivery on the current binding |
| false | true | Wait for the user to join explicitly |

`POST /v1/session/join` and `POST /v1/session/leave` require the current `product`, `namespace`, `nativeId` and `runtimeId`. Only an explicit join with these four fields clears a recorded exit. An automatic request adds `"automatic": true` to the join body. The router checks the live binding and exit record in the same write transaction as the membership change. A skipped automatic join returns HTTP 200 with the unchanged session. Read `session.joined` before receiving messages. Even a leave before the first join blocks later automatic requests.

An older router omits `left` and rejects the extra join field with HTTP 400 `invalid-fields`. Stop automatic attempts, tell the operator to upgrade and keep manual tools available. Never strip the field and retry. An older client can still explicitly join or leave on a new router. Closing the host, releasing a binding or losing a lease preserves the membership choice.

## Local nicknames

Each stable address can hold one nickname, unique across products and namespaces on this node. The nickname survives reconnects and `leave`. An offline member can receive queued messages. Sending to a holder who left returns `recipient-left`. Nicknames are independent of adapter display names and stay out of published session cards.

Both session routes require a current runtime binding, even before joining. Include `product`, `namespace`, `nativeId` and `runtimeId` plus the field below.

| POST route | Extra field | Result |
| --- | --- | --- |
| `/v1/session/rename` | `nickname` as a string or `null` to clear | `requestedName`, actual `nickname`, `shortcode` and `adjusted` |
| `/v1/session/nickname/transfer` | `recipient` as another local shortcode | Moves the caller's nickname. Fails with `recipient-has-nickname` if occupied. |

Names start with a letter or number and may continue with letters, marks, numbers, dots, underscores and hyphens. The router rejects names longer than 64 normalized code points and retains the original spelling for display. Other sessions' nicknames, roles and groups in every scope (including reserved deleted names), other local cards and visible remote cards reserve their names.

For a collision the router appends four random digits (1000–9999), shortening the base if needed. Repeating the request keeps the assigned suffix until the original name is free. After 20 unsuccessful attempts, `nickname-unavailable` leaves the current nickname intact.

The local console can POST `{address, nickname}` to `/v1/admin/session/rename` with the local admin token. The address must identify a local session, which can be offline. Use `null` to clear the nickname. The response has the same fields as `/v1/session/rename`. Only changes produce audit entries, with actor `local-admin`.

The admin route returns HTTP 400 with `invalid-session-nickname` for malformed fields, including strings containing NUL or unpaired surrogates and inputs longer than 256 UTF-16 code units. Invalid name syntax or more than 64 code points after normalization returns HTTP 400 with `invalid-name`. Both errors preserve the previous nickname.

An administrator can POST `{nickname, holder, recipient}` to `/v1/admin/nickname/transfer` with the local admin token. Both session references are shortcodes. An offline holder is eligible. A stale holder returns `nickname-holder-changed`. This operation releases the recipient's previous nickname. Transfers return `nickname`, `holder`, `recipient` and `releasedNickname` (or `null`). Both shortcodes stay unchanged.

## Message size

The body of a send or reply may contain at most **16,384 UTF-8 bytes** before JSON escaping. Count the exact text, including whitespace and line breaks. For example, 5,461 copies of `中` plus one ASCII character fill the limit. NUL and unpaired surrogates are invalid even if the text also exceeds the size limit.

The local HTTP router allows up to 128 KiB of JSON on `/v1/message/send` and `/v1/message/reply`. This accommodates the six-byte JSON escape for a one-byte control character and the routing fields. The router rejects an oversized HTTP body with `413 request-too-large`. Within that envelope it rejects malformed message text with `400 invalid-message` and excess UTF-8 bytes with `413 message-too-large`. These checks precede acceptance and create no delivery records.

Each scope and explicit group can contain up to 256 members. The [reference adapters](adapter-contract.md#message-and-response-limits) support a directory of 500 local sessions with maximum metadata and accept responses of up to 8 MiB of UTF-8 JSON.

## Target syntax

- `@ABCDE` is an exact shortcode.
- A bare name such as `Atlas` can identify a local nickname or a shared card. A bare role or group uses the sender's default or only scope. With multiple scopes and no default, specify `scope/name` for roles and groups.
- `project/lead` is a fully qualified logical name.
- A group is addressed by its configured logical name and expands to explicit stable addresses.

Names use Unicode NFKC normalization and Latin lowercasing. A sender must be a member of the selected scope for a role or group. Unknown and inaccessible names use the same `target-not-found` result.

If a nickname also matches a reserved name in any of the sender's scopes or a card for a different endpoint, `ambiguous-target` prevents delivery. Use an exact shortcode, qualified by node if needed. A card for the same holder counts as one match. Shortcodes and scoped names bypass nickname lookup. Receipts and message history distinguish `resolution.kind` values `nickname` and `public-name` (shared card).

## Acceptance transaction

The router accepts a message in one transaction. The transaction must:

1. verify that the sender is joined;
2. check the sender's `(senderAddress, requestId)` idempotency record;
3. resolve a target name or reply context;
4. capture the resolved scope, name, mode, version, and recipient addresses;
5. create the message and one delivery record per recipient;
6. persist the acceptance receipt or a deterministic routing rejection.

Name changes after this transaction do not change the message's recipients. A reply uses the original message's sender address and does not re-resolve the original target name.

A successful receipt contains at least:

```json
{
  "accepted": true,
  "messageId": "message-uuid",
  "recipientCount": 1,
  "queuedCount": 1,
  "failedCount": 0,
  "deliveries": [
    { "recipientAddress": "stable-address", "state": "pending" }
  ],
  "resolution": {
    "kind": "name",
    "scope": "project",
    "version": 3,
    "mode": "unicast",
    "targets": ["stable-address"]
  }
}
```

For a group, the receipt reports each member separately. A left member is recorded as `failed` with `recipient-left`; other joined members remain queued. If no valid group member remains, the router returns `empty-group` and does not create an all-failed message.

## Idempotency

`requestId` is scoped to the sender's stable address. The reference implementation keeps a 30-day tombstone window measured from the router's first persisted result.

The router stores a digest of the normalized request parameters, not a second copy of the message body for the tombstone. A repeated request with the same digest returns the original result. The same request ID with different parameters returns `request-id-conflict` (HTTP 409). Transaction and storage failures do not create a deterministic tombstone and may be retried.

Clients should use UUIDs or other random request IDs. A counter that resets after a process restart is unsafe.

## Delivery state machine

The public delivery state is intentionally small:

```text
pending ──native handoff accepted──> accepted
pending ──handoff proved impossible─> failed
pending ──dispatch crossed evidence boundary─> unknown
```

An adapter may use internal attempt phases such as `prepared` and `started`, but those phases are not a business completion signal. Before an irreversible native handoff, the adapter must win a conditional state transition that records the dispatch boundary. `leave` can then cancel only a still-uncommitted delivery. A started handoff remains `unknown` until the original attempt reports a result.

`accepted` means the native entry point accepted the message. It does not mean the agent read, understood, or acted on it. A reply is a new message and the reliable application-level indication that the receiving agent chose to respond.

## Leave and reattach

`leave` is a complete exit for that stable address:

- it cannot send or reply while left;
- pending or prepared deliveries for that recipient are marked `recipient-left`;
- a started native handoff is not withdrawn;
- rejoining restores eligibility for new messages only;
- old `recipient-left` deliveries are not revived automatically.

A session can inspect history only while its participant authorization remains recorded. When `leave` cancels a pending or prepared delivery, that recipient is removed from the message participant set; rejoining does not restore access to or revive that canceled delivery. If participation remains recorded, a session that needs to reply after leaving must rejoin first.

## Reply authorization

A reply carries the original `messageId`, not a target name. The router checks that the replying address is a participant in that message and routes the reply to the original sender. For a group message, a reply goes only to the sender, never to the entire group.

A reply sender must currently be joined and must still be recorded as a participant in the original message. A left reply sender receives `session-not-joined`; a canceled or otherwise unauthorized recipient receives `reply-not-authorized`. If the original sender has left, the router returns `recipient-left`. These outcomes do not redirect the reply.

## What the router does not decide

The protocol deliberately has no priority, interrupt, preemption, or model-completion field. A harness can expose a message immediately, queue it for the agent, or show it as a tool result according to its native behavior. The adapter reports only what it can prove about the handoff.
