# Sesswire Architecture

Sesswire is a message router for agent sessions. It connects products that already own an agent loop, without becoming another agent runtime or workflow scheduler.

The repository is a reference implementation. A different project can reproduce the same behavior in another language, storage engine, or transport as long as it preserves the routing contract and the observable state transitions described here.

## Design goals

- Give every native session a stable identity that survives process restarts.
- Resolve short codes and logical names without exposing product-specific addressing rules to other sessions.
- Deliver messages through the receiving harness's native extension point.
- Keep routing, delivery evidence, and business processing as separate concerns.
- Make the local implementation useful on one Windows machine while leaving room for node-to-node routing later.

Sesswire does not decide whether an agent should interrupt work, how a model should prioritize a message, or whether a message represents a completed task. Those decisions stay inside the receiving harness and agent.

## Four planes

### Control plane

The control plane defines where a message may go:

- stable session identity: `(product, namespace, nativeId)` mapped to an internal address;
- short code: a human-friendly exact address such as `@ABCDE`;
- an optional nickname unique to the local node across products and namespaces
- collaboration scope: an explicit membership boundary;
- logical name: a scope-owned alias such as `lead` or `project/lead`;
- group name: a scope-owned list of explicit session addresses;
- node identity, published session cards and, in a future message transport, address prefixes and next hops.

Adapters can set, clear or transfer the bound session’s [local nickname](protocol.md#local-nicknames). The local administrator controls roles, groups, scope membership and transfers on behalf of other holders.

### Data plane

The data plane accepts a message, resolves its target, fixes the recipient set, creates delivery records, and hands work to an adapter. It also records replies and exposes delivery status.

The router does not repeatedly resolve a queued message. If an administrator changes a logical name after acceptance, existing messages keep the recipient snapshot recorded at acceptance time.

### Adapter plane

An adapter is the network interface for a product harness. It translates between native product events and the Sesswire contract:

- obtain the native session identity;
- attach that identity to the stable Sesswire address;
- receive pending deliveries from the router;
- inject a message through a product-supported interface;
- report `accepted`, `failed`, or `unknown` with evidence;
- expose Sesswire operations to the agent when the harness supports tools.

The adapter must not implement name resolution, group expansion, retry policy, or sender identity based on model-provided text.

#### Adapter layout and compatibility

Each product owns a directory under `src/adapters/`. Product code imports common Node functionality through `shared/`. For example, `shared/session-client.js` manages local observation, heartbeats and delivery handoff. The product supplies the native identity and queue operation.

Claude Code loads its hooks as a standalone plugin. The two portable helpers for address display and router settings live inside that plugin so it can load without Node or files outside its directory. The corresponding modules in `shared/` re-export those same functions for Node callers.

Three paths at the adapter root have existing callers. Codex configurations launch `codex-mcp.js` over stdio. Installers check for `codex-statusline.js` during rollback. Applications can import `createQoderSdkSession` from `qoder-sdk.js`. Keep product logic in the product directories when updating these entry points.

The [adapter boundary tests](../test/adapters/boundaries.test.js) check the entry points and imports loaded by the standalone hooks and Node adapters. Include the new entry in the test when adding an adapter. See the [adapter contract](adapter-contract.md) for runtime behavior.

### Observation plane

The CLI and read-only web console expose sessions, names, messages, delivery records, and recovery evidence. They do not join a session or change the routing directory.

## Message flow

```mermaid
flowchart TB
  H["Native harness session\nCodex / Claude Code / Qoder / other"]
  A["Product adapter\nMCP / Hook / SDK / CLI"]
  C["Adapter contract\nobserve / join / poll / handoff / result"]
  R["Router core\nidentity / scope / names / groups / delivery"]
  T["Local transport\nHTTP / MCP / polling"]
  O["CLI and read-only console"]
  N["Future node links\nprefix / next-hop / hop limit"]
  H --> A --> C --> T --> R
  R --> O
  R -. future .-> N
```

For an outgoing message, the sequence is:

1. The sender calls `send` or `reply` through its adapter.
2. The router validates that the sender is joined.
3. The router parses a shortcode, scoped name or bare name.
4. The router resolves the name and captures the resolved addresses and directory version in one transaction.
5. The router creates one delivery record per recipient and returns an acceptance receipt.
6. The recipient adapter claims a pending delivery, records the dispatch boundary, and calls the native harness.
7. The adapter reports the native handoff outcome. The agent's later work is represented by a reply or another application-level message.

## Identity and attachment

A stable address is an identity. Online status is an attachment lease held by a running adapter. They are stored separately so that a restarted process can reattach to the same address and keep its shortcode and role mappings.

A new runtime binding increments the session generation and invalidates a stale binding. The router never infers identity from a sender string supplied in a model message; it uses the native identity captured by the adapter boundary.

### Node identity and address ownership

Each database has one local node ID. The runtime reconciles it with `node.id` under the instance lock. A missing file can be restored from the database. An invalid or conflicting file stops startup instead of changing the owner of existing sessions.

- An endpoint is identified by `(homeNodeId, address)`. The local endpoint key stays equal to the original session address. A peer address gets a separate internal key, even if its short code or address matches a local one. Remembering an endpoint never creates an adapter binding or grants access.
- Message identity is `(originNodeId, originMessageId)`. The mapping uses the final stored ID, not the caller's request ID. Local replies and adapter tools continue to use the local message ID.
- The schema upgrade snapshots v1–v7 databases before converting them to v8 in one transaction. It adds nickname ownership, an audit log and the resolution kind on messages. Existing adapter display names stay separate.

A separate, opt-in TLS listener supports pairing, connectivity checks and controlled session-card exchange. The optional `network.sqlite` stores trust decisions, local publication grants and remote directory snapshots independently from local messages. Remote cards are discovery-only: they never create a local adapter binding and cannot be used for `send` until the node message transport is enabled. A qualified target such as `lab:@ABCDE` cannot fall back to a local session.

## Address resolution

- A shortcode is an exact address and never broadcasts.
- A local nickname resolves without a scope. Conflicts with names reserved in the sender’s scopes or cards for another endpoint return `ambiguous-target`.
- A bare logical name uses the sender's default scope, or its only scope. If the sender has multiple scopes and no default, the sender must use `scope/name`.
- A fully qualified `scope/name` must belong to a scope of which the sender is a member.
- Unknown names and names the caller cannot access return the same `target-not-found` result.
- Names are normalized with Unicode NFKC rules and Latin lowercasing.
- A group expands to explicit members at acceptance. Groups are not recursively nested.

This gives names a DNS-like role while keeping delivery a switch-like operation: resolution chooses concrete addresses, and the data plane sends to those addresses.

## Delivery evidence

The router distinguishes transport evidence from business completion:

| State | Meaning |
| --- | --- |
| `pending` | The recipient is eligible and the adapter has not completed handoff. |
| `accepted` | The native queue, SDK input, or equivalent product entry point accepted the handoff. |
| `failed` | The adapter proved that handoff did not start or the native interface rejected it. |
| `unknown` | Dispatch crossed a boundary where the adapter cannot prove the final result. |

An `accepted` record does not mean that the model has read the message. An `unknown` record is not permission to replay blindly; the operator should inspect the attempt and recipient before deciding whether to retry.

## Local first, distributed later

![Local session routing and proposed direct and relayed LAN routes](assets/architecture.svg)

The current router, SQLite store, adapters and console run on one Windows PC. The [LAN peering proposal](lan-peering.md) (Chinese, routing not implemented) separates three decisions:

- **Discovery:** each node owns its sessions. Trusted peers cache the session cards shared with them. A card reveals neither local credentials nor message history.
- **Routing:** the sender resolves a target to a home node and stable session address. It tries a direct connection first, then an authorized relay if one is available. A retry can change the path but never the recipient.
- **Durability:** only nodes on the delivery path store a copy. The source keeps the pending message after a relay acknowledges it. The destination commits one delivery per recipient, returns a durable receipt and handles native dispatch locally. A relay can resume forwarding independently; repeated arrivals return the original receipt.

**The node that introduced two peers can disappear permanently.** Each peer stores its own trust decisions and contact information. Connected, authorized peers must be able to restart, refresh their directories, exchange messages and admit new neighbors without the introducer or a majority vote. An unreachable neighbor cannot hold up delivery to other destinations. The [partition test](lan-peering.md#四台机器对半断网) requires both pairs of a four-node LAN to operate independently.

The experimental [local peering controls](lan-peering.md#本机组网入口) let an operator pair machines from a locally authorized web session or the CLI. Both use the same local management service. The observation console remains read-only. Network management requires a separate short-lived grant. Peering never exposes that service to the LAN.

Adapters continue to talk to the local router. If no path is available, the router queues within the forwarding deadline. It cannot substitute another session for an offline destination.

## Reference implementation map

| Area | Reference path |
| --- | --- |
| Addressing and normalization | `src/core/addressing.js` |
| Local nickname allocation and transfer | `src/core/nicknames.js` |
| Scope and logical-name directory | `src/core/directory.js` |
| Node identity and storage migrations | `src/core/identity.js` and `src/core/schema.js` |
| Persistence and delivery state | `src/core/store.js` |
| Routing operations | `src/core/router.js` |
| Adapter dispatch boundary | `src/transport/dispatcher.js` |
| Local HTTP transport | `src/transport/server.js` |
| Shared Node session client | `src/adapters/shared/session-client.js` |
| Codex MCP and status line | `src/adapters/codex/` |
| Claude Code adapter | `src/adapters/claude-code/` |
| Copilot CLI adapter | `src/adapters/copilot/` |
| OpenCode adapter | `src/adapters/opencode/` |
| Qoder SDK adapter | `src/adapters/qoder/sdk.js` |
| Operator CLI and console | `src/cli/` and `src/console/` |

For the neutral operation and state contract, see [protocol.md](protocol.md). For a new product integration, see [adapter-contract.md](adapter-contract.md).
