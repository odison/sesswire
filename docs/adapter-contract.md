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

## Starting and reconnecting

After the host supplies a native ID, observe the session in the background. Resume delivery for an existing member even when automatic joining is off. Follow the [membership protocol](protocol.md#membership-and-automatic-joining) for a new session. Only the user can reverse an explicit exit. Joining updates the local directory without publishing a LAN card or submitting a prompt.

The per-product switch lives in `integrations.json` in the router data directory. For adapters that support it, version 1 enables automatic joining with a literal `true` at `products.<product>.autoJoin`. Unlisted products, unreadable files, malformed JSON and unknown versions disable it. If the file is absent, only the standalone Qoder launcher defaults to automatic joining. Adapters leave `changes` to the installer.

Resolve `SESSWIRE_URL` and `SESSWIRE_NAMESPACE` independently. When either is missing, read `router.json` from the data directory. The installer supplies a usable integer port and a nonblank namespace of up to 128 characters, for example `{"port":43129,"namespace":"local"}`. Ignore values overridden by the environment. Skip the file entirely when both variables are set. Use the defaults only when the file is absent.

An unreadable file, malformed JSON or an invalid required setting produces `router-config-invalid`. Leave the host and tools running without contacting a router. Reopen the session or restart the adapter after repairing the file. Connection retries do not reload settings. Use HTTP on `127.0.0.1` only, with `SESSWIRE_TOKEN` or the existing `router.token`. Never create credentials or forward them on a redirect.

The host can start while the router is offline. Failed observations retry after roughly 1, 2, 4, 8 and 16 seconds, then every 30 seconds at most, with jitter. A competing live binding uses the slow retry interval, except in Codex where a window switch needs a two-second retry. Tools report unavailability during backoff. Recovery observes the same native identity and keeps the original shortcode, nickname and pending deliveries. It never replays a failed tool invocation. Shut down retries and release the exact binding on host exit.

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

## Message and response limits

Send and reply tools must describe the [16,384-byte UTF-8 limit](protocol.md#message-size). A schema length in characters alone cannot enforce it. Preserve the original text and show the byte limit when reporting `message-too-large`.

The reference adapters accept up to 8 MiB of UTF-8 JSON per router response. This accommodates a fully escaped claim, a directory of 500 local sessions with maximum metadata (about 3.73 MiB before sharing fields), and a receipt for a full 256-member group (about 42 KiB with all members joined). A response error after a send can occur after persistence. Reuse the same request ID when retrying transport errors to avoid creating a second message.

On Windows, escaping quotes and backslashes can make a valid body too long for Codex. The adapter checks the complete quoted command line, including the executable, thread ID, delivery envelope and terminating NUL. If it exceeds 32,767 UTF-16 code units, the adapter skips process creation and continues with the next delivery. It never truncates or splits the message. The sender can call `sesswire_status` to see `failed` with `codex-queue-windows-command-line-too-long` in the delivery's `detail` field.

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

All five adapters share nine session tools. Codex also advertises two display tools described under [Codex display and delivery](#codex-display-and-delivery). Claude Code uses its native MCP prefix and argument names. Use the spelling and argument names for the receiving product when replying.

| Operation | Codex CLI / Copilot CLI / Qoder SDK / OpenCode CLI and Desktop | Claude Code |
| --- | --- | --- |
| Inspect identity | `sesswire_identity` | `mcp__sesswire__identity` |
| Set or clear a nickname | `sesswire_rename(nickname)` | `mcp__sesswire__rename(nickname)` |
| Give a nickname to another session | `sesswire_transfer_nickname(recipient)` | `mcp__sesswire__transfer_nickname(recipient)` |
| Join | `sesswire_join` | `mcp__sesswire__join` |
| Leave | `sesswire_leave` | `mcp__sesswire__leave` |
| List joined sessions | `sesswire_directory` | `mcp__sesswire__sessions` |
| Send | `sesswire_send(target, body)` | `mcp__sesswire__send(target, body)` |
| Reply | `sesswire_reply(message_id, body)` | `mcp__sesswire__reply(replyTo, body)` |
| Check status | `sesswire_status(message_id)` | `mcp__sesswire__status(messageId)` |

Identity and join report `shortcode`, `nickname` and `joined`. The identity tool also reports `online` and `left`. An older router yields `left: null` because it cannot distinguish a previous exit. Local directory entries include the nickname when available. Directory tools accept an optional exact `shortcode`. No lookup is required before sending. Allow Qoder's reply tool as `mcp__sesswire__sesswire_reply` when a test requires a reply.

Pass a string to set a [local nickname](protocol.md#local-nicknames) or `null` to clear it. Report the router’s actual nickname. Only transfer it on an explicit user request, using the recipient’s local shortcode. If the router predates nickname support, report that it needs an upgrade and keep other tools available.

## Current adapter mappings

- **Codex CLI** uses the native `threadId` on each MCP tool call. Only a status resource read can initiate automatic joining. See [Codex display and delivery](#codex-display-and-delivery).
- **Claude Code** registers tools at `session.start` and uses the current session ID. Only interactive sessions with the `claude` switch enabled can automatically join. A one-shot `-p` invocation cannot. Subagents share the main session identity.
- **GitHub Copilot CLI** starts background observation when `joinSession` returns and reads the `copilot` switch. It checks every tool invocation against that session ID, including subagent calls. The CLI normally skips extensions with `-p`. If a user forces the extension to load there, it cannot reliably identify that mode. The adapter calls `session.send({ prompt, mode: 'immediate' })`. An idle session starts a turn. A busy session receives the message at the next step of its current task, or in a follow-up turn if the final model request is already running. A nonempty message ID confirms that the CLI accepted the message, not that the model has read it. A timeout, exception or missing ID yields `unknown` and the adapter does not repeat the submission.
- **Qoder** uses the SDK's `system/init` session ID and an input queue. Direct calls to `createQoderSdkSession` default to `autoJoin: false` regardless of installation settings. Pass `autoJoin: true` for a guarded automatic request. Directly opened Qoder CLI and desktop sessions are outside this integration.
- **OpenCode CLI** uses a server plugin for tools and a TUI plugin to bind each interactive root session. Call `sesswire_join` explicitly in each new root session. Child sessions and one-shot runs cannot join. A matching native queue receipt confirms handoff. See [OpenCode limitations](harness-compatibility.md#opencode-cli-verification).
- **OpenCode Desktop** on Windows uses the same `opencode` session identity and server tools as the CLI. The window plugin binds local root tabs after the user visits them. Each new root requires an explicit `sesswire_join`. Switching tabs keeps a visited tab eligible for delivery. Closing it releases the binding and preserves membership. The local service must be running. If the host reports a server change during inspection, the window discards that result. Before submitting a prompt it can repeat the inspection within the original deadline. A different service instance or an expired deadline prevents submission even if the directory and tab IDs still match. The window never retries the prompt itself. See [Desktop verification](harness-compatibility.md#opencode-desktop-verification).
- **CodeBuddy** has native MCP and Hook probes, but no production adapter. The probes are evidence about integration points, not a supported end-to-end transport.

See [harness-compatibility.md](harness-compatibility.md) for the support levels and promotion criteria.

### Claude Code status line

The plugin adds the Sesswire address below the original terminal status text through the `StatusLine` render hook. It leaves the user's `statusLine` setting unchanged. Without an existing command, the address appears on its own. On narrow screens the nickname can be omitted. When no row or too few columns remain, the plugin passes the original text through unchanged.

Rendering reads only the current window's cached label. Observations, heartbeats and tool results refresh it when the label changes. The address stays visible during a disconnect, with an offline marker until the binding recovers. A competing runtime shows as connecting. Session switches clear the previous address immediately. Subagent completion does not switch the displayed session. Use `mcp__sesswire__identity` to check membership when the footer is hidden.

After `/clear` or `/resume` the plugin waits for Claude to report a different session ID. Returning to an earlier conversation restores its address, nickname and membership, including a previous decision to leave. Each visit has a separate runtime binding. Pending receipts stay with the original delivery attempt.

### Qoder launcher

Run `npm run qoder:session` to open a new SDK session. The initial READY prompt may cost one model call. The launcher joins automatically when `integrations.json` is absent. If the file exists, only version 1 with `products.qoder.autoJoin` set to `true` enables automatic joining.

Without `--join`, disabled automatic joining stops the launcher before SDK startup or READY. A recorded exit or an older router rejecting the automatic request causes the launcher to explain the reason, close the session and exit with a nonzero status. It never falls back to an ordinary join.

Run `npm run qoder:session -- --join` or append `--join` to the installed command for an explicit join, including on older routers. The launcher passes `explicitJoin: true` for this startup only. It creates a new SDK session and cannot resume a previous one. Installation settings stay unchanged.

During a router outage the launcher keeps the SDK running and retries the binding without sending READY again. It checks membership before retrying an interrupted join. Once membership is confirmed, a later disconnect cannot replay the explicit join or undo a subsequent leave.

The SDK's `ready` promise can resolve while the router is offline. The launcher waits for `firstBinding` to report the first successful observation, including after a retry, before reporting membership. Closing the session before that observation resolves `firstBinding` to `null`.

## Codex display and delivery

The MCP server advertises `sesswire_statusline` for use by the Codex status line. Only a read of `ui://sesswire/codex-statusline` with a valid UUID in `params._meta["com.openai/codex-statusline-state"].thread.id` can start display tracking. The provider returns cached status while the adapter checks the queue backend and connects. The user-facing tools always use their own native identity.

With automatic joining enabled, only the first displayed ID in a process qualifies. Background subagents and `exec` did not read the resource in Windows Codex 0.177.4 tests. A child opened in the foreground qualifies unless this process already saw a tool call for that ID marked `thread_source=subagent`. Existing members can reconnect and users can explicitly join other threads.

The adapter releases the old display binding on a thread switch or after ten seconds without a read. It stops taking new work and finishes any submission already started. Membership and pending messages survive. A disconnect watch also releases the binding if Codex kills the adapter abruptly. Tool-only sessions that have never appeared on the display have no display timeout.

Before the first turn, the adapter can bind only when its direct parent runs `codex app-server ... --managed-daemon`. The asynchronous check caches its result without logging or forwarding the command line. On timeout, access denial, any other error or an unrecognized parent, the adapter waits for token usage or a tool call on that thread and a subsequent status read. It generates no test message or model request. Pass a custom `CODEX_HOME` through to the MCP server so the queue uses the same home.

On Windows, Codex 0.177.4 launched the MCP server directly with `--no-daemon` or the tested command-line provider overrides. Both windows processed deliveries after the first turn. Parent detection and delivery before the first turn have not been verified on macOS.

The read-only `sesswire_overview` tool looks up the calling thread's cached snapshot. It makes no router requests, starts no binding, and cannot resume paused claims or extend a display lease. The adapter still remembers native subagent metadata to prevent automatic joining. If the thread has no cached observation, its membership and online flags are `null` and its state is `unknown`. Calling `sesswire_identity` explicitly can reconnect an existing member and resume delivery.

The text result and optional `ui://sesswire/codex-overview` MCP Apps card use the same fixed status labels. A retry or competing binding overrides a previously online snapshot. Nickname changes and transfers can take until the next heartbeat to appear. Each call returns a snapshot.

The adapter keeps the card resource discoverable even when the client omits UI MIME types. In an isolated test, Codex App Server 0.180.0 retained the tool's UI metadata and read the HTML resource without declaring a UI MIME type. Rendering the card in Codex Desktop remains unverified.

The card acknowledges a valid MCP Apps `2026-01-26` initialization response once. When a successful result contains only text, the card displays that text literally. An invalid handshake or a tool error directs the user to the tool's text result without copying diagnostic details into the card.

If `codex queue` exits nonzero and its complete diagnostic identifies the target thread as missing a rollout, delivery fails with `codex-thread-not-ready`. The adapter pauses new claims until that thread shows activity. This message is not replayed. Other nonzero exits remain `unknown`. The adapter retains at most 4 KiB of standard error in memory and sends only the evidence code to the router.

### Optional Codex resume hook (experimental)

The installer leaves this hook off. It requires both a router with [member-only resume](protocol.md#membership-and-automatic-joining) and a Codex MCP adapter that lists `sesswire_resume`. Version 0.2.0 lacks both. For an isolated trial, use a dedicated Codex profile. Add the following entry to the `hooks.SessionStart` array in that profile's `hooks.json`, preserving existing entries. Review the hook in Codex before trusting it. Remove only this entry to disable it.

```json
{
  "matcher": "^resume$",
  "hooks": [
    { "type": "mcp_tool", "server": "sesswire", "tool": "sesswire_resume", "timeout": 6 }
  ]
}
```

The hook is scoped to a profile. Other Codex clients using it may run the same hook. The adapter reads the native thread ID only from MCP metadata. The tool accepts no arguments and returns `{}` on success or a skipped resume. This result adds no instructions to the conversation and does not assert membership. A direct tool call has the same scope as a hook call. The adapter cannot tell which one invoked it.

Only a cold thread with an existing membership can reconnect through this path. Known subagents, threads tracked by the CLI display and paused deliveries are skipped. A competing live binding remains with its owner. Retries check membership again. An unsupported router reports `router-upgrade-required`. The hook never falls back to joining or creating a session. A regular tool call or a status-line read keeps its own observation rules.

On Windows, isolated App Server tests with 0.180.0 and 0.180.0-alpha.5.1 used two threads and a local simulated model. Unsubscribing A unloaded it about 60 seconds later. B kept its binding. Resuming A and reading its overview left it offline. The first turn ran the hook once, restoring the original short code. A second turn did not rerun it. After an explicit leave and process restart, the hook left A offline. These tests did not cover the Desktop UI or wake-up without user input.

### Codex status line compatibility

Before changing a provider, pass the parsed `[tui]` table to `checkCodexStatusline(tui)` in [codex/statusline.js](../src/adapters/codex/statusline.js). The result contains `supported`, `missing` and `reason`. If unsupported, keep the original settings, name the missing items and point users to `sesswire_identity` or `sesswire_join`. Another provider, malformed items, unknown items, `task-progress` and `pull-request-number` prevent automatic selection. The snapshot lacks task progress and the full permission context for PR lookups. Check the original configuration because Codex can filter unknown items before sending a snapshot. A manually selected provider cannot restore a previous provider. If the snapshot contains unsupported items, it names them and skips display-driven binding.

The first row follows `config.statusline_items` in order, including legacy aliases. An empty selection leaves only the Sesswire row. The second row shows the current thread's nickname, shortcode and connection state, for example `● SW 始皇 @UATWK`. A small viewport or inline mode may clip this row. A thread switch discards cached workspace values. Only selected local fields refresh in the background, at most once every five seconds. Branch changes count committed lines since the merge base, excluding uncommitted changes. If the remote default branch cannot be confirmed locally, omit the count. No remote fetch or PR lookup runs.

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
