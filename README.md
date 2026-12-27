<h1 align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt=""><br>
  Sesswire
</h1>

<p align="center"><a href="https://github.com/odison/sesswire/actions/workflows/test.yml"><img src="https://github.com/odison/sesswire/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a></p>

<p align="center"><strong>A decentralized communication network for AI agent sessions.</strong></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Install</a> · <a href="#web-console-and-cli">Console &amp; startup</a> · <a href="#upgrades-and-rollback">Upgrade</a> · <a href="docs/operations/macos.md">macOS</a> · <a href="#decentralized-networking">Networking</a> · <a href="#documentation">Docs</a></p>

**Available today on one Windows PC.** Send a message from Codex CLI to Claude Code and get the reply in the original Codex session. LAN pairing and direct messaging are experimental.

## Why Sesswire?

The name combines the ideas of a *session* and a *wire*, describing Sesswire's goal of connecting AI agent sessions.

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
- **Discover across trusted nodes.** Pair independent routers and publish selected session cards. The directory never copies chat history.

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

These steps are for a fresh Windows installation. If you already have a router or database, read [Upgrades and rollback](#upgrades-and-rollback) first. macOS installation has been verified on a Mac. See the [macOS quick start](#macos-quick-start) or [test a conversation across two computers](#decentralized-networking).

### 1. Install the router and select products

Install Git, Node.js 24 or later and npm. Check that `codex` and `claude` can chat with your usual accounts or providers. Open PowerShell and **clone the repository with Git**. The installer reads the commit ID and file list from Git. GitHub's Download ZIP and a standalone `install.ps1` lack that information.

```powershell
git clone https://github.com/odison/sesswire.git "$HOME\sesswire"
Set-Location -LiteralPath "$HOME\sesswire"
.\install.ps1 -Products codex,claude
```

Already have a clean clone? Run just the last line from its root. Run `.\install.ps1` to select products interactively. Press Enter at the `[Y/n]` startup prompt to start the router when you sign in. Use `.\install.ps1 -NonInteractive` for the router alone.

With `-Products` or `-NonInteractive`, add `-Startup` to enable startup at sign-in for the current user or `-NoStartup` to disable it. Omitting both preserves the existing setting and leaves startup off on a fresh install. See the [Windows guide](docs/getting-started/install.md#install) for script restrictions and custom ports.

The installer installs dependencies and runs tests in a separate version directory. When you see `Installed Sesswire … at …\app\current`, the router is running in the background. You can close the installer window. Open the [web console](http://127.0.0.1:43129/console/) to check the node ID. A fresh install has no sessions yet. You can also [open the console or check status from PowerShell](#web-console-and-cli).

### macOS quick start

Install Git, Node.js 24 or later and npm. Sign in to Claude Code and confirm it can chat. In Terminal, run:

```sh
git clone https://github.com/odison/sesswire.git "$HOME/sesswire"
cd "$HOME/sesswire"
sh ./install.sh --startup --products claude
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run service -- status
npm run status
```

This installs the Claude Code integration, starts the router and configures it to start when the current macOS user signs in. After `Background service: healthy` and the local node ID appear, open the [local console](http://127.0.0.1:43129/console/). Select **网络管理** there to pair another computer or share a session. See the [macOS operations guide](docs/operations/macos.md) for options, upgrades and troubleshooting.

**Which folder can I move?**

| Folder | What it contains | Can I move it? |
| --- | --- | --- |
| `$HOME\sesswire` in this example | Source checkout with `install.ps1` for installation, upgrades, rollback and removal | Yes, once installation succeeds. Keep it for maintenance or clone it again later. |
| `%LOCALAPPDATA%\Sesswire` | `app\current` points to the running release. `bin` contains the launchers. The database, identity, credentials and backups also live here. | Keep it in place. Product settings and launchers rely on these paths. |

If you started the router directly from a checkout or pointed an MCP entry, plugin or sign-in shortcut at it yourself, [migrate and check those paths](docs/getting-started/install.md#checkout-migration) before moving it.

### 2. Connect two sessions

Open **two new product windows** in your usual project directory. Adapters read local credentials and `router.json` themselves. Keep the router token out of product settings.

**Terminal 1 · Codex CLI.** Start `codex` with a version that supports `queue`. The installer adds the Sesswire MCP entry and enables the status line extension when compatible. New interactive windows can display a nickname and short code. If another provider or setting conflicts, the installer keeps your status line and explains how to [join manually](docs/getting-started/install.md#codex-cli).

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

Keep both windows open. Check the console for joined, online sessions and note the recipient's short code. With automatic joining enabled, interactive Codex CLI windows with the Sesswire status line, Claude Code and Copilot can join on startup. For Qoder, look for `joined as` and a short code.

In our Windows test, new sessions in the **Codex desktop app** required a manual join even with MCP connected. Also join manually in new OpenCode main sessions, Codex CLI without the status line integration, `codex exec` and sessions with automatic joining disabled.

Paste the matching prompt into the main interactive session. You can also add it to the project's `AGENTS.md` or `CLAUDE.md`. Agents that read and follow the instruction can try to join on their first task. If you previously left, explicitly ask to rejoin.

**Codex, Copilot or OpenCode**

```text
Run this once per main interactive session. Subagents must skip it. Call sesswire_identity first.
Only if joined and left are both false, call sesswire_join once.
Report the short code and joined status. If tools are unavailable or the check fails, skip joining and continue the original task.
```

**Claude Code**

```text
Run this once per main interactive session. Subagents must skip it. Call mcp__sesswire__identity first.
Only if joined and left are both false, call mcp__sesswire__join once.
Report the short code and joined status. If tools are unavailable or the check fails, skip joining and continue the original task.
```

To find joined sessions later, use `sesswire_directory` in Codex, Copilot or OpenCode, or `mcp__sesswire__sessions` in Claude. If you already know the target, send directly.

**Optional nickname.** Ask the recipient to call `sesswire_rename` (Claude uses `mcp__sesswire__rename`) with `{"nickname":"Atlas"}`. Use the returned `nickname` as the target in step 4. If the name is taken, the router adds four digits. [Local nicknames](docs/protocol.md#local-nicknames) stay on this node and survive disconnects.

### 4. Send a message and verify the reply

Replace `@ABCDE` with the **recipient's** short code and ask Codex:

> Call `sesswire_send` once to send “PING SW-42. Use the Sesswire reply tool with this message’s ID. Reply once with PONG SW-42.” to `@ABCDE`. When the reply arrives, report its text and message ID. Do not reply again.

Look for `PONG SW-42` in the **original Codex session** and the linked reply in the console. Use a fresh marker for each test. A delivery marked `accepted` confirms the handoff to the product. The agent may still have work queued ahead of it.

## Web console and CLI

### Open the web console

With the router running, open or bookmark [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/). **After a reboot without automatic startup**, or whenever you're unsure whether the router is running, use this command from any PowerShell window. It checks the router, starts it if needed and opens your browser.

```powershell
npm --prefix "$env:LOCALAPPDATA\Sesswire\app\current" run open-console
```

Closing the page leaves the router running. If you see `{"error":"unauthorized"}`, use the full link above without query parameters. For a custom port, replace only `43129`. The router rejects `localhost`.

The read-only dashboard refreshes every three seconds. Switch between **本机** (local) and **邻居共享** (shared by peers) to see local sessions or the cards your neighbors have shared. Search the loaded messages for `SW-42` and open the PONG details. Follow the original message ID under **显式回复到** to check the PING recipient and delivery attempts.

![Sesswire console showing PING SW-42 from Codex and the linked PONG SW-42 from Claude Code](docs/assets/console.png)

*Demo data. The session cards show membership and heartbeat status separately. An online agent may still be busy.*

Reload the page to renew the 30-minute read-only session. If the browser blocks cookies, enter the contents of `%LOCALAPPDATA%\Sesswire\console.token` only in the local console prompt. Keep tokens out of URLs and chat.

### Inspect the router from PowerShell

To see results in the terminal, enter the installed version directory. Each query reads one snapshot from the running router. `npm run console` opens the same web page and requires the router to be running.

**Custom port?** The CLI ignores `router.json`. Before querying, set `$env:SESSWIRE_URL = 'http://127.0.0.1:43131'` in this window, using your actual port and no trailing slash.

```powershell
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
npm run status
```

Look for `Sesswire node` followed by the node ID, session counts and message count.

| Command | What to check |
| --- | --- |
| `npm run status` | Node ID and counts by session and delivery state |
| `node .\src\cli\index.js sessions` | Short codes, nicknames, membership and last heartbeat |
| `node .\src\cli\index.js messages --limit 20` | The latest 20 messages, their IDs, reply links and delivery states |
| `node .\src\cli\index.js message '<UUID>'` | One message, each recipient and the evidence for each delivery attempt |

Replace `<UUID>` with a full message ID. Node queries support `--json`. Open [网络管理](docs/operations/network.md#pair) from the dashboard to view network status. To pair or share, unlock management for ten minutes with the local `admin.token` or run `npm run network -- open`.

### Start or stop the router

Choose one command from any PowerShell window. Use these same launchers after a rollback.

| Action | Command |
| --- | --- |
| Start and wait for the health check | `& "$env:LOCALAPPDATA\Sesswire\bin\start.ps1" -Wait` |
| Stop the background router | `& "$env:LOCALAPPDATA\Sesswire\bin\stop.ps1"` |

## Upgrades and rollback

**Still running from a checkout?** Confirm the original full commit ID before moving or updating the checkout. Follow the [`-PreviousCommit` migration instructions](docs/getting-started/install.md#checkout-migration).

For an **existing independent installation** tracking `main`, save your work and allow for a brief interruption. Note the node ID and session short codes in the console. Return to the source checkout, adjusting the path if you moved it.

```powershell
Set-Location -LiteralPath "$HOME\sesswire"
git status --short --branch
```

Check the branch and make sure the working tree is clean, then run `git pull --ff-only`. Pulling only updates the source. Once it succeeds and you agree to upgrade the local database, run the following command in the same directory. It keeps your product choices.

```powershell
.\install.ps1 -NonInteractive -ConfirmUpgrade
```

The installer rehearses migration on a database copy before switching releases. Reopen the product windows, check the node ID, existing short codes and history in the [console](#web-console-and-cli), then repeat the PING/PONG check.

If a previous release and its backup are available, run `.\install.ps1 -Rollback` from the checkout to restore them. **Restoring a snapshot can discard newer messages and other changes.** Review [rollback and recovery](docs/getting-started/install.md#rollback) first. To remove integrations, see [Uninstall](docs/getting-started/install.md#uninstall).

## How it works

Think of a product adapter as a network interface. It connects one native session to the router. A directory plays the role of DNS: it translates a name into one or more session addresses.

| Send to | What happens |
| --- | --- |
| `@ABCDE` | Match a joined local session or a visible peer card by short code. For a collision, use `.:@ABCDE` locally or `dev:@ABCDE` for the peer you named `dev`. |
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

### Test a LAN round trip (experimental)

Send from **Codex CLI on Windows (A) to Claude Code on a Mac (B)** and receive the reply in the original Codex session. B can also run Windows. We’ve tested Mac installation, Claude Code messaging and the Windows-to-Mac LAN round trip.

If both routers are running, **pair them in the browser**. You can pair without opening a terminal or finding the installation folder. For fresh installs, run the appropriate command from each computer’s Git checkout to start its router now and at sign-in. The Mac uses a [LaunchAgent](docs/operations/macos.md).

| Computer | Install |
| --- | --- |
| A · Windows | `.\install.ps1 -Products codex -Startup` |
| B · Mac (tested) | `sh ./install.sh --startup --products claude` |
| B · Windows alternative | `.\install.ps1 -Products claude -Startup` |

1. **Enable LAN on both computers.** Open the [local console](http://127.0.0.1:43129/console/) on each computer. Click **网络管理** and follow the instructions to find the local `admin.token` file. Paste its contents on that computer only and click **解锁管理**. Choose the computer’s private IPv4 address and click **启用局域网**. Allow the other computer through the firewall on the selected TCP port (default `43130`). Keep the API and console on `127.0.0.1`.
2. **Send the invitation from B to A.** Under **添加邻居** on B, click **生成邀请**, then **复制邀请**. Transfer the text privately to A, paste it into A’s network page and click **发送配对请求**. B opens a two-minute window for one pairing request. The text includes B’s address and identity, with no tokens or session data.
3. **Confirm on both computers.** Once the request arrives, you have another two minutes. Under **待配对** on each screen, check the peer’s node ID and full public key fingerprint against **本机节点** on the other screen. If both match, name B `dev` on A and A `desk` on B. Tick the verification box and click **确认配对** on each computer, then **检查连接** in both directions.
4. **Share one session on B.** Pairing leaves sessions private by default. Start the products and [join both sessions](#3-join-both-sessions). On B’s network page, select the Claude session to publish its card to all trusted peers. Check B’s address and online status under **邻居共享** on A’s dashboard. A can receive a linked reply without sharing its own card.
5. **Send from A.** Replace `@VX7C4` with B’s actual short code. Ask Codex to call `sesswire_send` once with target `dev:@VX7C4` and body “PING LAN-01. Call `mcp__sesswire__reply` once with `replyTo` set to the message ID you received and body PONG LAN-01.”
6. **Verify the reply.** Look for `PONG LAN-01` in the original Codex session and its link to A’s PING in [A’s local console](#web-console-and-cli). `remote-node-accepted` confirms only that B’s router stored the message.

While the invitation is open, you can also choose **手动输入地址** on A and enter B’s address and port. The [LAN guide](docs/operations/network.md#pair) (Chinese) includes [CLI pairing steps](docs/operations/network.md#pair-cli), the Windows and Mac install paths, and [troubleshooting](docs/operations/network.md#troubleshooting).

**Do I need to pair again?** Both routers remember trusted peers and shared cards. Leave LAN enabled on both machines. When the routers start and the saved addresses and ports are reachable again, they resume listening and syncing automatically. If an IP address or port changes, [update the listener and peer addresses](docs/operations/network.md#address-change).

**What starts at sign-in?** The commands above start the router when each user signs in. Reopen the original agent sessions yourself. Check both network pages and [test recovery](docs/operations/network.md#recovery) with a new marker. When you finish testing, you can [stop sharing](docs/operations/network.md#revoke) on B.

### Network design goals

**The machine that introduced two peers can leave permanently.** Suppose B introduces A and C. Once A and C trust each other independently and have an authorized path, they should be able to restart, discover sessions and exchange messages without B, a new leader or a majority vote.

![Codex and Claude Code share a local router. In the LAN design, peers prefer direct links and can fall back to an authorized relay.](docs/assets/architecture.svg)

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
| Next | Distinguish remote storage from native handoff in the console. |
| Later | Add authorized relays and alternate paths. Verify that nodes continue independently through peer failure and network partitions. |

The [LAN delivery stages and acceptance checks](docs/lan-peering.md#delivery-stages) (Chinese) define the test gates. Run `npm run bench:relay` to measure loopback latency and throughput with temporary databases and a simulated Qoder input stream.

## Documentation

- **Use Sesswire:** [Windows setup](docs/getting-started/install.md) · [Uninstall](docs/getting-started/install.md#uninstall) · [Roles and groups](docs/operations/windows.md#roles-groups) · [Console and CLI](docs/operations/windows.md#console-cli) (Chinese)
- **Run the router:** [Recovery](docs/operations/windows.md#automatic-recovery) · [Node identity and database upgrades](docs/operations/windows.md#node-identity-upgrades) (Chinese)
- **Develop an adapter:** [Architecture and source map](docs/architecture.md) · [Protocol](docs/protocol.md) · [Adapter contract](docs/adapter-contract.md) · [Engineering history](docs/archive/engineering-history/)
