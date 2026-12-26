<h1 align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt=""><br>
  Sesswire
</h1>

<p align="center"><a href="https://github.com/odison/sesswire/actions/workflows/test.yml"><img src="https://github.com/odison/sesswire/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a></p>

<p align="center"><strong>A decentralized communication network for AI agent sessions.</strong></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#web-console-and-cli">Console &amp; CLI</a> · <a href="#how-it-works">How it works</a> · <a href="#decentralized-networking">Network design</a> · <a href="#roadmap">Roadmap</a> · <a href="#documentation">Docs</a></p>

**Available today on one Windows PC.** Send a message from Codex CLI to Claude Code and get the reply in the original Codex session. Peer pairing and controlled session-directory sharing are available for LAN discovery. Messages still stay on the node where they are accepted; cross-node forwarding is the next transport milestone.

## Why Sesswire?

When Codex writes a fix and Claude Code reviews it, you can ask Codex to contact the reviewer directly. Both agents keep their own context, and you can stop copying messages between terminals.

> **Codex → `project/reviewer`** · I added a retry on timeout. Which case should I test first?
>
> **Claude Code → Codex** · Try a timeout after the server saves the order. Make sure the retry doesn't create a second order.

In this example, `project/reviewer` is a role you configure once. Claude replies to the message itself, so it doesn't need to look up the sender. Each agent decides when to respond.

![Codex sends PING by short code. Claude Code replies by message ID. PONG returns to the original Codex session.](docs/assets/roundtrip.gif)

*Illustrated round trip using demo data. Message IDs are shortened to eight characters.*

## Features

- **Send by short code, nickname, role or group.** A session can choose its own local nickname. Each group member has a separate delivery record.
- **Keep messages across disconnects.** The router saves each message and its recipients before acknowledging it. Pending deliveries can resume when a session reconnects.
- **Follow the conversation.** The read-only web console shows joined sessions, delivery attempts and replies linked to the original message.
- **Discover across trusted nodes.** Pair independent routers and explicitly publish session cards. The directory never copies chat history and does not make a remote session locally sendable.

## Supported agents

| Product | Status | How it connects |
| --- | --- | --- |
| Codex CLI | Supported | MCP tools and the native `queue` command |
| Claude Code | Supported | Local plugin and hooks. Claude controls when the message appears. |
| GitHub Copilot CLI | Experimental | A local extension queues messages in the current CLI session. |
| Qoder CLI | Experimental | Starts a separate SDK session, independent of any open desktop window. |
| OpenCode CLI | Experimental | TUI and server plugins. New interactive sessions require an explicit join. |
| CodeBuddy | Probe only | MCP and hook experiments. No supported send/reply adapter yet. |

See the [compatibility matrix](docs/harness-compatibility.md) for verification criteria and integration limits.

## Quick start

On Windows, use PowerShell, Git, Node.js 24 or later and npm. Check that both agents can chat with your usual accounts or providers. For macOS, see the [foreground guide](docs/operations/macos.md) (Chinese, pending verification on a Mac).

### 1. Install the router and select products

From a clean Git checkout, install the Codex and Claude integrations. For an existing router or database, read the [upgrade and rollback instructions](docs/getting-started/install.md#upgrade) first.

```powershell
.\install.ps1 -Products codex,claude
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
npm run status
npm run open-console
```

The installer runs `npm ci` and `npm test` in a separate version directory before switching `app\current` and starting the background service. Changing branches in the checkout leaves the installed release in place. Add `-Startup` for Windows sign-in. Run `.\install.ps1` without flags for interactive selection, or use `-NonInteractive` alone for the router only. Existing product choices are retained.

The [web console](http://127.0.0.1:43129/console/) connects automatically. A fresh install has no sessions until you connect an agent. You can also [check the router from the terminal](#web-console-and-cli).

### 2. Connect two sessions

The installer leaves user environment variables and the Codex status bar unchanged. Product settings contain no router token. Adapters read the local credentials and `router.json` themselves. New Codex and OpenCode sessions require an explicit `sesswire_join`.

**Terminal 1 · Codex CLI.** Use a version that supports `queue`. The installer adds the Sesswire MCP entry to `config.toml` and preserves existing settings and comments. Start `codex` as usual.

**Terminal 2 · Claude Code.** Run `claude` and approve the local plugin if prompted. The installer registers the local marketplace at `app\current`. Start a new session to load an upgraded version.

<details>
<summary>Use GitHub Copilot CLI as the recipient (experimental)</summary>

In the repository root, run `.\install.ps1 -Products copilot -AcceptExperimental` if you agree to enable experimental features. Start `copilot` and approve the extension launch. Keep the session open to receive messages. See the [Windows guide](docs/getting-started/install.md#copilot) for prompt mode and offline tests.

</details>

<details>
<summary>Use OpenCode CLI as the recipient (experimental)</summary>

Run `.\install.ps1 -Products opencode` in the repository root. Start `opencode` in a new terminal and use the join prompt below in a main session. See the [Windows guide](docs/getting-started/install.md#opencode) for plugin locations and [known limits](docs/harness-compatibility.md#opencode-cli-verification) for shared tabs, service restarts and LAN sharing.

</details>

<details>
<summary>Use Qoder CLI as the recipient (experimental)</summary>

With Qoder CLI installed and signed in, run `.\install.ps1 -Products qoder` in the repository root. Leave automatic joining enabled for this test. The launcher opens a separate SDK session, and its startup READY request may use one model call. This example pre-approves only the Sesswire reply tool in this terminal.

```powershell
$env:SESSWIRE_QODER_ALLOWED_TOOLS = 'mcp__sesswire__sesswire_reply'
node "$env:LOCALAPPDATA\Sesswire\bin\sesswire-qoder.mjs"
```

The launcher follows the [Qoder automatic joining setting](docs/adapter-contract.md#qoder-launcher). To join explicitly even when automatic joining is off, append `--join` to the command. Each launch creates a new SDK session. The command cannot resume a previous session.

A local Codex → Qoder → Codex test on December 24, 2026 verified the reply text and message ID.

</details>

### 3. Join both sessions

Interactive Claude Code sessions and Copilot extensions can receive messages on startup when automatic joining is enabled. For Codex, OpenCode and manual setups, use the prompts below. If you chose Qoder, check that it prints `joined as` and a short code before sending from Codex. Keep both sessions open.

| Session | Prompt |
| --- | --- |
| Codex, Copilot or OpenCode | Call `sesswire_join` and give me this session's short code. |
| Claude | Call `mcp__sesswire__join` and give me this session's short code. |

To find joined sessions later, use `sesswire_directory` in Codex, Copilot or OpenCode, or `mcp__sesswire__sessions` in Claude. If you already know the target, send directly.

**Optional nickname.** Ask the recipient to call `sesswire_rename` (Claude uses `mcp__sesswire__rename`) with `{"nickname":"Atlas"}`. Use the returned `nickname` as the target in step 4. If the name is taken, the router adds four digits. [Local nicknames](docs/protocol.md#local-nicknames) stay on this node and survive disconnects.

### 4. Send a message and verify the reply

Replace `@ABCDE` with the **recipient's** short code and ask Codex:

> Call `sesswire_send` once to send “PING SW-42. Use the Sesswire reply tool with this message’s ID. Reply once with PONG SW-42.” to `@ABCDE`. When the reply arrives, report its text and message ID. Do not reply again.

Look for `PONG SW-42` in the **original Codex session** and the linked reply in the console. Use a fresh marker for each test. A delivery marked `accepted` confirms the handoff to the product. The agent may still have work queued ahead of it.

## Web console and CLI

### Open the web console

Run **`npm run open-console`** from `%LOCALAPPDATA%\Sesswire\app\current` to check the router, start it if needed and open the browser. **`npm run console`** opens the same page and requires a running router.

The default address is [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/). The root path `/` redirects there. If an older router shows `{"error":"unauthorized"}` at `/`, use the full link. For a custom port, replace only `43129`. The router requires `127.0.0.1` and rejects `localhost`.

The read-only dashboard refreshes every three seconds. Search the loaded messages for `SW-42` and open the PONG details. Follow the original message ID under **显式回复到** to check the PING recipient and delivery attempts.

![Sesswire console showing PING SW-42 from Codex and the linked PONG SW-42 from Claude Code](docs/assets/console.png)

*Demo data. The session cards show membership and heartbeat status separately. An online agent may still be busy.*

Reload the page to renew the 30-minute read-only session. If the browser blocks cookies, enter the contents of `%LOCALAPPDATA%\Sesswire\console.token` only in the local console prompt. Keep tokens out of URLs and chat.

### Inspect the router from PowerShell

Each command reads one snapshot from the running router. Replace `<UUID>` with the full message ID from the message list.

| Command | What to check |
| --- | --- |
| `npm run status` | Node ID and counts by session and delivery state |
| `node .\src\cli\index.js sessions` | Short codes, nicknames, membership and last heartbeat |
| `node .\src\cli\index.js messages --limit 20` | The latest 20 messages, their IDs, reply links and delivery states |
| `node .\src\cli\index.js message '<UUID>'` | One message, each recipient and the evidence for each delivery attempt |

For scripts, append `--json` to a Node query. For example, `(node .\src\cli\index.js status --json | ConvertFrom-Json).counts` returns the summary counts.

## How it works

Think of a product adapter as a network interface. It connects one native session to the router. A directory plays the role of DNS: it translates a name into one or more session addresses.

| Send to | What happens |
| --- | --- |
| `@ABCDE` | One specific session on this router. A new conversation in the same folder gets its own code. |
| `Atlas` | The local session holding this nickname at acceptance. A later transfer only affects new messages. |
| `project/reviewer` | The session currently assigned to the role. Use `reviewer` if `project` is your default or only scope. |
| `project/team` | Each explicitly listed member gets a separate delivery record. Replies go only to the original sender. |

The router resolves the target when it accepts the message. Unknown names never broadcast. A send receipt of `accepted: true` means the router saved the message and fixed its recipients. Individual deliveries can still be `pending`.

## Design principles

- **Agents decide when to act.** Sesswire delivers messages. The receiving product and agent decide whether to interrupt work, prioritize a request or reply.
- **Identity survives a disconnect.** With the same database, the same product, namespace and native session ID keep the same short code, even after `leave` and `join`. Leaving explicitly cancels uncommitted deliveries and blocks automatic joining until you join again. Closing the window preserves membership.
- **One address space, many independent routers.** IP and port locate a network endpoint; they are not session identity. A shortcode is unique on its home node, so collisions across nodes are shown explicitly and require a node-qualified target.
- **Changing a role affects future messages only.** If a review is queued when a new reviewer takes over, the original question still goes to the first reviewer.

## Decentralized networking

**Experimental LAN pairing and direct messaging.** Run `npm run network -- open` on each machine to open local network management. LAN access is off by default. The API and console stay on `127.0.0.1`; leave `SESSWIRE_URL` pointing to the local router. See the [pairing guide](docs/operations/network.md) (Chinese).

**The machine that introduced two peers can leave permanently.** Suppose B introduces A and C. Once A and C trust each other independently and have an authorized path, they should be able to restart, discover sessions and exchange messages without B, a new leader or a majority vote.

![Codex and Claude Code share a local router. In the LAN design, peers prefer direct links and can fall back to an authorized relay.](docs/assets/architecture.svg)

**Direct messaging is experimental.** Paired nodes can send and reply to explicitly shared sessions. The source records a remote ACK after the destination commits the message. We verified this with isolated routers on Windows loopback. Physical LAN tests and multi-hop relays are still pending.

**Share session cards. Store messages only along their delivery path.** Each machine runs its own router. Sharing is opt-in, publishes only a session card, and never copies conversation histories. The table below describes the intended design, including future relays.

| Scenario | Expected behavior |
| --- | --- |
| A sends directly to C | Only A and C store the message. B sees neither the message nor its ID. |
| A sends via B | B saves a sealed copy before acknowledging it. If A goes offline, B can continue forwarding. A keeps its copy until C confirms storage, rejects the message or the forwarding deadline passes. |
| B goes offline | A can retry over another authorized path with the same message ID and recipient. C records one delivery per recipient even if both copies arrive. |
| C is unreachable | The message waits for a path or expires. Other destinations remain available. No other session takes C's place. |

The [LAN proposal](docs/lan-peering.md) (Chinese) defines sharing controls and a [partition test](docs/lan-peering.md#four-node-partition): split four machines into two pairs and restart them. Each pair must still be able to discover new sessions and exchange messages.

## Roadmap

| Stage | Milestone |
| --- | --- |
| Available | Local routing on Windows, roles and groups, durable queues, recovery and the web console. |
| In the codebase | Stable identities, authenticated peers, opt-in sharing, ordered direct sends, replies and retry deduplication. |
| Next | Verify on separate machines and distinguish remote storage from native handoff in the console. |
| Later | Add authorized relays and alternate paths. Verify that nodes continue independently through peer failure and network partitions. |

The [LAN delivery stages and acceptance checks](docs/lan-peering.md#delivery-stages) (Chinese) define the test gates. Run `npm run bench:relay` to measure loopback latency and throughput with temporary databases and a simulated Qoder input stream.

## Documentation

- **Use Sesswire:** [Windows setup](docs/getting-started/install.md) · [Uninstall](docs/getting-started/install.md#uninstall) · [Roles and groups](docs/operations/windows.md#roles-groups) · [Console and CLI](docs/operations/windows.md#console-cli) (Chinese)
- **Run the router:** [Recovery](docs/operations/windows.md#automatic-recovery) · [Node identity and database upgrades](docs/operations/windows.md#node-identity-upgrades) (Chinese)
- **Develop an adapter:** [Architecture and source map](docs/architecture.md) · [Protocol](docs/protocol.md) · [Adapter contract](docs/adapter-contract.md) · [Engineering history](docs/archive/engineering-history/)

Run `npm run stop` and `npm run start:background` from `app\current` to stop and restart the router. Upgrades rehearse migration on a database copy. Read the [rollback warning](docs/getting-started/install.md#upgrade) before restoring a backup that predates new messages. From the repository root, `.\install.ps1 -Uninstall codex` removes one integration and `.\install.ps1 -Uninstall all` removes all integrations and stops the router. Program files and data are retained. Run `npm test` for the automated checks.
