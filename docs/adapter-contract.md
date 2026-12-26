# Sesswire Adapter Contract

An adapter is a thin translation layer between one agent harness and the Sesswire router. It is the only component that should contain product-specific assumptions.

## Responsibilities

An adapter must:

- obtain the native session ID from a trusted harness boundary;
- call `observe` and keep the stable Sesswire address;
- maintain the runtime binding and heartbeat while the native session is alive;
- expose identity, join, leave, directory, send, reply, and status operations when the harness supports tools;
- claim pending deliveries for the correct native session;
- inject the normalized message using a documented product interface;
- report `accepted`, `failed`, or `unknown` with concise evidence;
- close cleanly without inventing a new session identity.

An adapter must not:

- trust a sender identity typed into message text;
- resolve logical names locally;
- expand groups locally;
- choose message priority or interrupt a model;
- replay an `unknown` handoff without operator or protocol evidence;
- change scope ownership or logical-name mappings.

## Native identity boundary

The adapter must bind a Sesswire session to an identity supplied by the harness itself, such as MCP metadata, a hook event, or an SDK session ID. A shared server process, a display name, a project path, or a model-provided field is not sufficient by itself.

If a product cannot provide a stable or per-call identity, the adapter should remain experimental until it can prove that two concurrent sessions cannot be mixed.

## Normalized delivery envelope

The router sends an adapter a message with the following logical fields:

```json
{
  "id": "message-uuid",
  "senderAddress": "stable-sender-address",
  "senderShortcode": "@ABCDE",
  "recipientAddress": "stable-recipient-address",
  "body": "message text",
  "replyTo": null
}
```

The adapter may format this for the harness, but it should preserve the message ID and tell the receiving agent how to call `reply` with that ID. The sender shortcode is presentation data; the stable address is the routing identity.

## Handoff sequence

The reference adapter path separates routing from native submission:

1. Poll or receive a pending delivery for the bound stable address.
2. Claim it with the current runtime binding and generation.
3. Record the dispatch-start boundary before the irreversible native call.
4. Submit the formatted message to the harness.
5. Report one result with evidence:
   - `accepted`: the native queue or SDK input accepted it;
   - `failed`: the adapter proved submission did not start or was rejected;
   - `unknown`: submission crossed a boundary but the final outcome cannot be proved.
6. Keep the message ID available for an explicit reply.

The internal reference routes are `/v1/adapter/poll`, `/v1/adapter/claim`, `/v1/adapter/start`, and `/v1/adapter/result`. Another implementation may use a different transport while preserving the same ordering and state semantics.

## Tool surface

Codex CLI, GitHub Copilot CLI and the Qoder SDK use the same seven tool names. Claude Code registers six tools and returns the session identity on join. Use the spelling and argument names for the receiving product when replying.

| Operation | Codex CLI / Copilot CLI / Qoder SDK | Claude Code |
| --- | --- | --- |
| Inspect identity | `sesswire_identity` | Returned by join |
| Join | `sesswire_join` | `mcp__sesswire__join` |
| Leave | `sesswire_leave` | `mcp__sesswire__leave` |
| List joined sessions | `sesswire_directory` | `mcp__sesswire__sessions` |
| Send | `sesswire_send(target, body)` | `mcp__sesswire__send(target, body)` |
| Reply | `sesswire_reply(message_id, body)` | `mcp__sesswire__reply(replyTo, body)` |
| Check status | `sesswire_status(message_id)` | `mcp__sesswire__status(messageId)` |

Identity and join report `shortcode` and `joined`. Identity also reports `online`. Directory tools accept an optional exact `shortcode`. No lookup is required before sending. The Qoder session launcher joins automatically. Allow its reply tool as `mcp__sesswire__sesswire_reply` when a test requires a reply.

## Current adapter mappings

- **Codex CLI** uses an MCP server and a native queue handoff. The adapter obtains the native thread identity from MCP metadata and reports the queue observation result.
- **Claude Code** uses the local plugin and hook integration. It registers Sesswire tools in the Claude session and uses the product session identity at the hook boundary.
- **GitHub Copilot CLI** uses a local extension. It checks each tool invocation against the session ID returned by `joinSession`. New sessions must call `sesswire_join`. A nonempty message ID from `session.send({ prompt, mode: 'enqueue' })` confirms queue acceptance only. A timeout, exception or missing ID yields `unknown` and the adapter does not repeat the submission.
- **Qoder CLI** uses the Qoder Agent SDK and an input queue. The current implementation launches a separate SDK session; it is not an adapter for an already-open Qoder desktop window.
- **CodeBuddy** has native MCP and Hook probes, but no production adapter. The probes are evidence about integration points, not a supported end-to-end transport.

See [harness-compatibility.md](harness-compatibility.md) for the support levels and promotion criteria.

## Adding a new adapter

Use this sequence:

1. Prove how to obtain a per-session native ID.
2. Prove how to inject one message into an existing session without creating a replacement session.
3. Prove what the product's acknowledgement means and record the boundary as `accepted`, `failed`, or `unknown`.
4. Implement identity observation and heartbeat before enabling send/receive.
5. Add join, leave, send, reply, status, reconnect, and concurrent-session tests.
6. Run a real smoke test with a unique marker and inspect both the native transcript and the Sesswire delivery record.
7. Document limitations before marking the harness supported.

A new adapter should be useful even when the model is busy: delivery timing belongs to the harness. The adapter must not simulate priority by injecting keystrokes, terminating a process, or silently starting a second session.
