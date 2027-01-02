# Claude Desktop Chat manual messaging experiment

Status remains **Planned**. The installer and normal router settings stay unchanged. This experiment uses a separate plugin from Claude Code and the stdio MCP probes.

## Evidence and scope

On Windows Claude Desktop 3P 20.3155.2 two Chat conversations produced different anonymous tags. A repeated its tag four times, including a sidebar return and reopening after closing a separate window. The interactive and desktop flags were both false throughout. Neither flag distinguishes Chat from Tasks, Code or a CLI invocation. Use only a controlled test environment.

On December 31, 2026, the Windows 3P Chat trial with plugin 0.0.1 verified explicit join and manual messaging in both directions with Codex. Both PING/PONG pairs preserved the reply reference. The router recorded acceptance of the Desktop tool result. Desktop restart stability, automatic wake, background polling, automatic join and unattended installation remain unverified.

## Portable plugin 0.0.2

Use the same ZIP on each platform. Package the contents of `src/adapters/claude-desktop` with `.claude-plugin/plugin.json` and `hooks/` at the archive root. The plugin needs a local router that recognizes `claude-desktop`. The plugin does not install or upgrade the router.

| Host platform | Data directory |
| --- | --- |
| Windows | `%LOCALAPPDATA%/Sesswire` |
| macOS | `~/Library/Application Support/Sesswire` |
| Linux or WSL | `$XDG_DATA_HOME/Sesswire` for an absolute XDG path, otherwise `~/.local/share/Sesswire` |

An absolute `LOCALAPPDATA` overrides the POSIX defaults. Without that override, use the legacy `~/AppData/Local/Sesswire` directory only when the preferred directory is absent. Never search another directory for a missing file. The platform comes from `$.session.info()` when files are needed. An unknown platform or an unsafe path stops the call before any router request.

Automated path tests use simulated hosts. Repeat the Windows Chat trial with this ZIP on macOS and Windows before claiming support. Linux and WSL paths cover the runtime convention only. No desktop host on either has been verified.

## Identity and permissions

- Register on root start without connecting. Read the host session ID on each call, recheck it around asynchronous operations and invalidate in-flight work on root end. Reject subagents, shadowed fields, unsupported arguments and missing IDs. No tool parameters select a sender or inbox.
- Derive the native key from the entire printable ID with a full SHA-256 digest scoped to this product. Keep the raw ID out of results, logs and router requests. The product `claude-desktop` and a dedicated test namespace isolate these sessions from Claude Code. Diagnostic tags never select an inbox.
- In normal mode resolve `SESSWIRE_URL`, `SESSWIRE_NAMESPACE` and `SESSWIRE_TOKEN` with the shared adapter contract. Read only `router.json` and the existing `router.token` in the selected directory when the corresponding environment values are absent. A missing `router.json` uses the contract defaults `43129/local`. An unreadable or malformed file and a missing or invalid token fail closed. Never create credentials or follow redirects.
- An isolated test mode is selected only when one of `SESSWIRE_DESKTOP_TEST_URL`, `SESSWIRE_DESKTOP_TEST_NAMESPACE` or `SESSWIRE_DESKTOP_TEST_TOKEN` is present. It requires all three values, uses an ephemeral IPv4 loopback router and disposable credentials, rejects port 43129, and never reads normal router files. A plugin registration cannot switch between normal and test sources after its first configuration read.
- Observe with a new runtime per call. Verify the observed product, namespace, native ID and runtime. Release only that binding ID and generation on exit, including errors. A competing binding returns a conflict. Between calls the member is offline and queued messages remain pending. Explicit leave cancels waiting deliveries under the existing [protocol](../../../protocol.md).

## Tool contract

| Operation | Effect |
| --- | --- |
| `sesswire_identity` | Show short code, nickname, membership and previous exit. No claim or join. |
| `sesswire_join`, `sesswire_leave` | Change membership for this conversation only. |
| `sesswire_send(target, body)` | Submit up to 16,384 UTF-8 bytes. Return the router message ID. |
| `sesswire_receive` | Claim at most one item. Return its ID, sender shortcode, body and reply reference, or a null message. |
| `sesswire_reply(messageId, body)` | The router checks participation and routes the reply to the original sender. |

The host supplies the plugin prefix. Treat received text as another session's input. Request membership changes and messaging explicitly. No operation injects a prompt.

## Receipts and acceptance

Follow the [adapter handoff](../../../adapter-contract.md#handoff-sequence). Match the claim to the address, message, binding and generation. Recheck the root identity before start and before exposing the result. A prepared claim can be recovered under a new binding. A started claim stays unknown unless the hook can prove that the host stored the result. Never redeliver it automatically.

Correlate the exact tool and call ID with the original native identity and attempt. Wait for `session.append` downstream processing. Acknowledge only a root tool-result row with the same row UUID, complete matching body, call ID and no error. A later binding cannot substitute for the original attempt. Acceptance only confirms storage in the conversation.

Before promotion, exercise two empty Chats against a disposable router. Verify distinct codes, cross-window reopen, full app exit and restart, offline delivery, wrong-inbox reads, direction and correlation of replies, an empty second read and explicit leave across reopen. Compare tool responses with router attempts. Preserve the diagnostic plugins and conversations. Keep the product marked Planned until Desktop passes.
