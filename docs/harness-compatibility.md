# Harness Compatibility

Compatibility is tracked by evidence, not by whether a product can start an MCP server. A harness is considered compatible only when Sesswire can identify the right native session, deliver to that existing session, and report the handoff boundary honestly.

Status in this document is current as of December 24, 2026.

## Support levels

| Level | Meaning |
| --- | --- |
| Supported | A maintained adapter exists and its core identity, routing, and handoff behavior are covered by automated or documented local verification. |
| Experimental | A working integration exists, but it has a material boundary such as a separate launcher, limited reconnect behavior, or incomplete native confirmation. |
| Probe | Native extension points have been investigated, but there is no production adapter contract. |
| Planned | No maintained adapter exists yet; the required native entry point still needs to be selected or verified. |

## Current matrix

| Harness | Integration point | Level | Current boundary |
| --- | --- | --- | --- |
| Codex CLI | MCP adapter plus native queue handoff | Supported | `accepted` proves queue handoff, not model completion. |
| Claude Code | Local plugin and hook adapter | Supported | Native product behavior and upstream availability still affect when a message becomes visible. |
| Qoder CLI | Qoder Agent SDK session launcher | Experimental | Starts a separate SDK session; it does not attach to an already-open Qoder desktop window. |
| CodeBuddy | MCP and PostToolUse Hook probes | Probe | Native identity and approval behavior have been probed; no maintained Sesswire send/reply adapter is published. |
| Other MCP-capable CLIs | Product-specific MCP or CLI adapter | Planned | Need proof of stable session identity and inbound delivery to an existing session. |
| Desktop IDE agents | Plugin, Hook, SDK, or native channel | Planned | Each product needs a supported, authenticated message injection boundary. |
| Sesswire across machines | Node-to-node routing | Planned | Requires authenticated peers, owned address prefixes, next-hop routing, and hop limits. |

The matrix intentionally does not treat a product provider, model, account, or relay as a harness. Sesswire routes sessions; it does not provide provider authentication.

## Evidence rules

A test result should state which layer was proven:

1. **Router accepted**: the Sesswire transaction created a message and delivery records.
2. **Adapter accepted**: the adapter handed the message to a native queue, SDK input, or equivalent interface.
3. **Native session received**: the product transcript or native event shows the target session saw the message.
4. **Agent processed**: the agent produced an explicit reply or other application-level result.

Only the first two layers can be inferred from a normal `accepted` delivery record. The third and fourth layers require product-specific evidence.

## Promotion criteria

An experimental or probe integration can move to Supported when it demonstrates:

- a trusted per-session native identity;
- stable reattachment after adapter restart;
- explicit join and leave behavior;
- unicast and reply routing without sender confusion;
- delivery to an existing session while it is idle and while it is busy, with timing documented;
- a deterministic response to an offline or unavailable native endpoint;
- no silent duplicate handoff after reconnect or an `unknown` outcome;
- a reproducible smoke test and a documented limitation list.

## How to add a harness

Start with [adapter-contract.md](adapter-contract.md). Keep a product-specific probe under `tools/probes/native/` until the identity and handoff boundaries are proven. A probe can record native behavior without becoming part of the supported adapter surface.

For CodeBuddy, the current probe guide and dated evidence are in [tools/probes/native/README.md](../tools/probes/native/README.md) and the archived engineering reports. For Qoder, use the SDK session launcher described in the [Windows install guide](getting-started/install.md).