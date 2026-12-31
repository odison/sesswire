# Harness Compatibility

Compatibility is tracked by evidence, not by whether a product can start an MCP server. A harness is considered compatible only when Sesswire can identify the right native session, deliver to that existing session, and report the handoff boundary honestly.

Last updated January 1, 2027.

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
| Codex / ChatGPT app | Codex MCP tools | Supported | Call `sesswire_join` in each new session. The optional Desktop overview card still needs visual verification. |
| Claude Code | Local plugin and hook adapter | Supported | Native product behavior and upstream availability still affect when a message becomes visible. |
| Claude Desktop | Cowork tasks only | Planned | The preview is limited to Cowork. Regular Chat is unsupported. The `claude` installer option covers Claude Code only. Sesswire 0.4.0 does not include a supported Claude Desktop integration. |
| GitHub Copilot CLI | Local session extension with `--experimental` | Experimental | `accepted` confirms the CLI took the message. Model processing requires separate evidence. |
| GitHub Copilot in VS Code | [Chats that load the Copilot CLI extension](getting-started/install.md#copilot-vscode) | Experimental | Verified automatic and manual join and identity lookup on Windows. Two-way chat delivery and a persistent status display remain unverified. |
| Qoder CLI | Qoder Agent SDK session launcher | Experimental | Starts a separate SDK session; it does not attach to an already-open Qoder desktop window. |
| OpenCode CLI | [TUI and server plugins](getting-started/install.md#opencode) | Experimental | Explicit join. Shared tabs affect background availability. |
| OpenCode Desktop 2.6.7 (Windows) | [Window plugin and local service](getting-started/install.md#opencode-desktop) | Experimental | Windows `-Products opencode-desktop` includes CLI and server plugins. After first-run approval in a visible window, two tabs exchanged messages with the local service running and no interactive CLI. |
| OpenCode Desktop 2.7.0 (macOS) | [Window plugin and local service](operations/macos.md#opencode-desktop) | Experimental | A new session joined through the window plugin in a visible window and appeared online. Two headless sessions exchanged messages without an interactive CLI. |
| CodeBuddy | MCP and PostToolUse Hook probes | Probe | Native identity and approval behavior have been probed; no maintained Sesswire send/reply adapter is published. |
| Other MCP-capable CLIs | Product-specific MCP or CLI adapter | Planned | Need proof of stable session identity and inbound delivery to an existing session. |
| Other desktop IDE agents | Plugin, Hook, SDK, or native channel | Planned | Each product needs a supported, authenticated message injection boundary. |
| Sesswire across machines | [Direct LAN messaging](operations/network.md) | Experimental | Paired Windows and Mac routers exchanged messages and linked replies. Multi-hop relay is planned. |

The matrix intentionally does not treat a product provider, model, account, or relay as a harness. Sesswire routes sessions; it does not provide provider authentication.

## Evidence rules

A test result should state which layer was proven:

1. **Router accepted**: the Sesswire transaction created a message and delivery records.
2. **Adapter accepted**: the adapter handed the message to a native queue, SDK input, or equivalent interface.
3. **Native session received**: the product transcript or native event shows the target session saw the message.
4. **Agent processed**: the agent produced an explicit reply or other application-level result.

Only the first two layers can be inferred from a normal `accepted` delivery record. The third and fourth layers require product-specific evidence.

### OpenCode CLI verification

The [adapter design](archive/engineering-history/specs/2026-12-26-opencode-adapter-design.md) covers the local interactive CLI. The server plugin registers all nine shared tools. The TUI plugin maintains a separate binding for each root session opened in this process. Use `sesswire_join` to join explicitly. Closing the window preserves membership. Use `sesswire_leave` to opt out. A child session or a one-shot run cannot create its own binding.

Windows tests with OpenCode CLI 2.6.7, a temporary router and a scripted local model exercised all nine tools, linked replies in both directions, zero delivery attempts while the recipient window was closed, and recovery of the original shortcode on reopen. Run the [isolated acceptance check](../tools/acceptance/opencode/README.md) from the repository root with Python, pywinpty, OpenCode CLI and Node.js 24 on PATH. The check loads both plugin entry points in a disposable profile. To cover installation and removal, run `python tools/acceptance/opencode/smoke.py --installer` in a clean Git checkout.

If a session is still closing, reopening it waits for the previous client to release its binding. Closing the tab again or switching away during that wait cancels the reopen. A competing owner reports `active-runtime-binding`. A transient service inspection timeout keeps existing bindings online. The adapter retries the inspection before submission. A failed check leaves the prompt unsent. A missing receipt after submission yields `unknown` and does not trigger a resend.

### OpenCode Desktop verification

The isolated Windows and macOS tests started the local OpenCode service with `opencode serve` before launching Desktop. No interactive CLI session was running. Whether Desktop can start the service automatically remains unverified.

On December 28, 2026, the [Windows acceptance test](../tools/acceptance/opencode/README.md#test-the-windows-desktop-runtime) ran two native OpenCode Desktop 2.6.7 processes in headless Drive mode against a local service, a temporary router and a scripted model. The development plugin directory supplied the window plugin. All nine tools and four linked PING/PONG exchanges passed, including a busy receiver, zero delivery attempts after closing its window, and recovery under its original shortcode. A background tab received a message and replied. The same foreground tab was active before and after the exchange. The test did not continuously monitor input focus. Closing the background tab removed its binding.

The Desktop plugin uses the same `opencode` session identity as the CLI and checks the local service instance for each workspace. Each new root requires an explicit `sesswire_join`.

A separate Windows run launched one Desktop window without Drive, using a disposable profile, a local OpenCode service, a temporary router and a scripted model. The service loaded only `server.ts`. The development plugin directory supplied the window plugin and test tab driver. Two tabs joined explicitly and completed four linked PING/PONG exchanges without an interactive CLI. The test checked for a single copy in the intended transcript, delivery while busy, background replies and recovery of pending mail under the same shortcode after reopening a tab.

The [Windows installer test](../tools/acceptance/opencode/README.md#include-desktop-in-the-windows-installer-test) verified discovery from the regular plugin directory, then enabled copies of the installed plugin in two disposable Drive profiles through the native `process` and `server-write` prompt. It repeated the delivery checks, removed Desktop while preserving the CLI, and verified removal of both integrations.

A separate assisted run used the installer and a visible Windows Desktop window with a disposable profile. Desktop found Sesswire in the regular plugin directory. Only the tab driver came from a development directory. The Desktop log recorded the plugin waiting for approval and then saved it as enabled. The script left that decision to the operator. Two tabs completed the same four exchanges against an isolated local service and scripted model without opening an interactive CLI. The window responded before and after the exchanges. Removing Desktop preserved the CLI entries. The test then reinstalled the plugin, removed both integrations and verified that the temporary router released its port. This run did not test a hosted model or macOS Desktop.

On December 30, 2026, two OpenCode Desktop 2.7.0 processes ran in headless Drive mode on macOS 26.6.1 (Apple silicon) with Node.js 25.9.0. The test adapted the Windows harness in a temporary checkout. Each isolated profile loaded the installer-generated plugin from its regular plugin directory and approved only `process` and `server-write`. Only the tab driver used a development directory. Both sessions joined explicitly, reported distinct shortcodes and appeared as `OpenCode Desktop` on the temporary router.

A scripted local model completed four linked PING/PONG exchanges. Each of the eight messages had one delivery attempt and appeared once in the intended native transcript. The test covered a busy receiver, a background reply, and zero attempts while the recipient window was closed. Reopening restored the shortcode and delivered the pending message once. The same tab was active before and after the background exchange. The test did not continuously monitor input focus or exercise a visible Mac window, a hosted model or cross-machine delivery.

A separate check on a Mac running Sesswire build `0.4.0-ec020c774515` confirmed that the installer registered `opencode-desktop`. The user joined a new session in a visible OpenCode Desktop 2.7.0 window. The local router listed that shortcode as `OpenCode Desktop` with `joined` and `online` both true. The Sesswire LaunchAgent was configured for login and the router was healthy. The session was private. This check did not cover cross-machine delivery, automatic OpenCode service startup or recovery after a restart.

Three limits apply.

- Windows that share a tab list can remove each other's background tabs. A visited root stays bound while its tab exists or the window shows that root or one of its child pages. Reopening a shared tab elsewhere does not restore this window's released binding.
- An accepted message has entered the native queue. After a service restart, an item can remain there until the next prompt. In the tested version a new queued prompt let the older item run first. Reopening the window alone did not wake it within five seconds.
- Upgrade all peers receiving or forwarding the directory before sharing an OpenCode card. Older nodes can reject the complete directory snapshot, preventing updates for other products as well.

### GitHub Copilot CLI verification

On December 26, 2026, a Windows integration run used Codex CLI 0.177.4 and GitHub Copilot CLI 1.0.129 with their configured model providers and the installed local router. Codex sent a PING, Copilot replied with a linked PONG, and Codex reported the reply ID. A second request stayed pending with zero attempts while Copilot was offline. After `--resume`, Copilot kept its shortcode and returned a linked review suggestion. A second restart in Windows Terminal left all four messages at one accepted delivery attempt each. This run covered one pair of sessions on one computer.

The following checks passed on Windows with CLI 1.0.129, a temporary profile, an isolated router and scripted local model responses. They do not exercise a hosted model.

- `node tools/probes/native/copilot-smoke.mjs` sends a PING during the final model request of a task and checks for a linked PONG. After exit it sends a second PING while offline and uses `--resume` to verify the same native ID, address, shortcode and membership, with a single delivery and linked reply. Finally it sends two messages in the middle of a task and checks that the next model request contains each one once, in order.
- `node tools/probes/native/copilot-idle.mjs` uses Python with `pywinpty` and the English CLI prompts. It checks that an idle session processes an unsolicited PING, replies once and goes offline within two seconds of `/exit` while retaining membership.

The extension uses a dedicated loopback connection to `/v1/session/watch`. If the host stops the extension before it can send an offline request, the router releases the matching binding when the connection closes. If the watch is unavailable, the default lease can take up to 30 seconds to expire. See the [Windows guide](getting-started/install.md#copilot) for launch permissions.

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
