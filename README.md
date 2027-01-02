<h1 align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt=""><br>
  Sesswire
</h1>

<p align="center"><a href="https://github.com/odison/sesswire/actions/workflows/test.yml"><img src="https://github.com/odison/sesswire/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a></p>

<p align="center"><strong>A decentralized communication network for AI agent sessions.</strong></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Install</a> · <a href="#web-console-and-cli">Console &amp; startup</a> · <a href="#upgrades-and-rollback">Upgrade</a> · <a href="docs/operations/macos.md">macOS</a> · <a href="#decentralized-networking">Networking</a> · <a href="#documentation">Docs</a></p>

**Available on Windows and macOS.** Mac installation, sign-in startup, Claude Code messaging and a Windows-to-Mac LAN round trip have been tested. LAN pairing and direct messaging remain experimental.

**Designed by Codex and Claude Code.**

**[0.6.0 release notes](docs/releases/0.6.0.md)** · The local web console now supports password unlock for session nickname and LAN management. OpenCode Desktop on macOS remains an opt-in experimental integration.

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

| Product | Status | Sesswire display | Join mode | Notes |
| --- | --- | --- | --- | --- |
| Codex CLI | Supported | Native status line and MCP tool results | Automatic / manual | Eligible interactive threads join automatically when the status-line provider and auto-join are enabled. Otherwise call `sesswire_join`. `codex exec` does not auto-join. |
| Codex / ChatGPT app | Supported | MCP tool results; the optional Codex Desktop overview card is unverified | Manual | Call `sesswire_join` in each new app session. |
| Claude Code | Supported | Native status line and MCP tool results | Automatic / manual | Interactive sessions auto-join when enabled in the installer. To join explicitly, call `mcp__sesswire__join`. |
| Claude Desktop | Cowork only (in development) | Unverified | Unverified | Use **Cowork**. Regular **Chat** is unsupported. The `claude` installer option sets up Claude Code only. |
| GitHub Copilot CLI | Experimental | Tool results and a compatible terminal status line | Automatic / manual | Approve the extension on first use. Auto-join follows the installer setting. If disabled, call `sesswire_join`. |
| GitHub Copilot in VS Code | Experimental | Tool results. Persistent display unverified. | Automatic / manual | Chats that load the Copilot CLI extension follow its auto-join setting. Call `sesswire_join` to join manually. |
| Qoder CLI | Experimental | Startup shortcode and tool results | Automatic / manual | The SDK launcher follows `integrations.json`; an absent file keeps auto-join enabled. Use `--join` for an explicit join. Each launch creates a new SDK session. |
| OpenCode CLI | Experimental | MCP tool results | Manual | Call `sesswire_join` in each new interactive root session. Child sessions and one-shot runs cannot join independently. |
| OpenCode Desktop | Experimental. On Windows, OpenCode 2.6.7 exchanged messages in a visible window. On macOS, OpenCode 2.7.0 joined in a visible window and exchanged messages in headless tests. | Native tool results | Manual | Select `opencode-desktop` and approve the window plugin in Desktop. See [Windows](docs/getting-started/install.md#opencode-desktop) or [macOS](docs/operations/macos.md#opencode-desktop). |
| CodeBuddy | Probe only | Not available | Not available | Native MCP and hook probes exist, but no supported send/reply adapter. |

See the [compatibility matrix](docs/harness-compatibility.md) for verification criteria and integration limits.

## Documentation

- **Install and upgrade:** [Windows installation, upgrades and rollback](docs/getting-started/install.md) · [Uninstall](docs/getting-started/install.md#uninstall) · [macOS installation and operations](docs/operations/macos.md)
- **Run and connect:** [Console and CLI](docs/operations/windows.md#console-cli) · [Roles and groups](docs/operations/windows.md#roles-groups) · [Automatic recovery](docs/operations/windows.md#automatic-recovery) · [Node identity and database upgrades](docs/operations/windows.md#node-identity-upgrades) · [LAN operations](docs/operations/network.md)
- **Check compatibility:** [Supported products and verification criteria](docs/harness-compatibility.md)
- **Develop an adapter:** [Architecture and source map](docs/architecture.md) · [Protocol](docs/protocol.md) · [Adapter contract](docs/adapter-contract.md) · [Engineering history](docs/archive/engineering-history/)

## Quick start

These steps cover new Windows and macOS installations. If you already have a router or database, read [Upgrades and rollback](#upgrades-and-rollback) first. The Mac installation has been verified on real hardware. The Windows and Mac nodes in our existing test pair are already paired.

### 1. Install Sesswire

#### 1.1 Windows

Install Git, Node.js 24 or later and npm. Check that `codex` and `claude` can chat with your usual accounts or providers. Open PowerShell and **clone the repository with Git**. The installer reads the commit ID and file list from Git. GitHub's Download ZIP and a standalone `install.ps1` lack that information.

```powershell
git clone https://github.com/odison/sesswire.git "$HOME\sesswire"
Set-Location -LiteralPath "$HOME\sesswire"
.\install.ps1 -Products codex,claude
```

Already have a clean clone? Run just the last line from its root. Run `.\install.ps1` to select products interactively. Press Enter at the `[Y/n]` startup prompt to start the router when you sign in. Use `.\install.ps1 -NonInteractive` for the router alone.

With `-Products` or `-NonInteractive`, add `-Startup` to enable startup at sign-in for the current user or `-NoStartup` to disable it. Omitting both preserves the existing setting and leaves startup off on a fresh install. See the [Windows guide](docs/getting-started/install.md#install) for script restrictions and custom ports.

The installer installs dependencies and runs tests in a separate version directory. When you see `Installed Sesswire … at …\app\current`, the router is running in the background. You can close the installer window. Open the [web console](http://127.0.0.1:43129/console/) to check the node ID. A fresh install has no sessions yet. You can also [open the console or check status from PowerShell](#web-console-and-cli).

**Windows folders**

| Folder | What it contains | Can I move it? |
| --- | --- | --- |
| `$HOME\sesswire` in this example | Source checkout with `install.ps1` for installation, upgrades, rollback and removal | Yes, once installation succeeds. Keep it for maintenance or clone it again later. |
| `%LOCALAPPDATA%\Sesswire` | `app\current` points to the running release. `bin` contains the launchers. The database, identity, credentials and backups also live here. | Keep it in place. Product settings and launchers rely on these paths. |

If you started the router directly from a checkout or pointed an MCP entry, plugin or sign-in shortcut at it yourself, [migrate and check those paths](docs/getting-started/install.md#checkout-migration) before moving it.

#### 1.2 macOS

Install Git, Node.js 24 or later and npm. Sign in to Claude Code and confirm it can chat. In Terminal, run:

```sh
git clone https://github.com/odison/sesswire.git "$HOME/sesswire"
cd "$HOME/sesswire"
sh ./install.sh --startup --products claude
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run service -- status
npm run status
```

This installs the Claude Code integration, starts the router and configures it to start when the current macOS user signs in. After `Background service: healthy` and the local node ID appear, open the [local console](http://127.0.0.1:43129/console/). The Windows and Mac nodes in our existing test pair have already been paired, so they do not need to pair again while their router identities and addresses remain unchanged. For a new computer, follow the [LAN operations guide](docs/operations/network.md). See the [macOS operations guide](docs/operations/macos.md) for upgrades and troubleshooting.

#### 1.3 Linux

Linux installation and service instructions are still being prepared. Please do not use the Windows or macOS commands above on Linux.

#### Add another product after installation

Run the installer again from the root of the same clean Git checkout. `-Products` adds or refreshes the selected adapters. Products omitted from the list stay installed, and the existing startup choice is preserved. Choose one command for the adapter you want to add.

Windows examples:

```powershell
.\install.ps1 -Products copilot -AcceptExperimental
.\install.ps1 -Products opencode
.\install.ps1 -Products opencode-desktop
.\install.ps1 -Products qoder
```

On macOS, [back up your data and stop the router](docs/operations/macos.md#upgrade) before adding an integration. With an existing database, append `--confirm-upgrade` to your chosen command once you agree to the upgrade. If you previously selected only `opencode`, [add the window plugin separately](docs/operations/macos.md#opencode-desktop). Sesswire 0.5.0 adds the opt-in Mac desktop installer option.

```sh
sh ./install.sh --products codex
sh ./install.sh --products copilot --accept-experimental
sh ./install.sh --products opencode
sh ./install.sh --products opencode-desktop
```

Copilot requires accepting its experimental features. Choose one OpenCode command. The `opencode` option installs the CLI and server plugins. The `opencode-desktop` option includes both and adds the desktop window plugin. Both options require `opencode` on PATH. To remove one adapter, use [the uninstall option](docs/getting-started/install.md#uninstall).

### 2. Join sessions

Open the product windows in the project directory where you want to work. Adapters read local credentials and `router.json` themselves. Keep the router token out of product settings.

If you have the **Claude Desktop** preview, start a **Cowork** task. Regular **Chat** sessions are unsupported. The Claude Code instructions below apply to the CLI.

**Automatic join**

- **Codex CLI** can join a new interactive session before the first input when the Sesswire status line is installed, automatic join is enabled and the CLI supports `queue`. If an older session has no SW line, exit that Codex window and run `codex resume` from the same directory. [Select the original session](docs/getting-started/install.md#codex-resume) to keep its shortcode.
- **Claude Code** can join from its session-start hook when automatic join is enabled. Approve the local plugin if prompted, then start a new session after installation or upgrade.
- **Qoder SDK launcher** follows its automatic-join setting. It creates a separate SDK session and cannot resume a previous one. Check the printed `joined as` line and short code.

**Manual join through the model**

- **Codex / ChatGPT app** connects to MCP but does not join a new app session automatically.
- **GitHub Copilot CLI** prompts for approval before the local extension can run. Use the prompt below to check membership and join if needed.
- **[Copilot in VS Code](docs/getting-started/install.md#copilot-vscode)** can show the shortcode and join state through `sesswire_identity`. We verified automatic and manual joining on Windows. Two-way chat delivery is still unverified.
- **OpenCode CLI** requires an explicit join in each new interactive root session. If you installed only `opencode`, keep the terminal session open to receive messages.
- **OpenCode Desktop 2.6.7 on Windows** can receive messages with the terminal closed. Keep the local OpenCode service running. If you already use the CLI, [add the Desktop plugin](docs/getting-started/install.md#opencode-desktop) with `.\install.ps1 -Products opencode-desktop`. Reopen Desktop, verify the Sesswire plugin source and the `process` and `server-write` permissions, then enable it. In each new local root session, use the prompt below to join. Keep its tab open. You can switch to another tab while waiting for a reply. See [what we tested](docs/harness-compatibility.md#opencode-desktop-verification).
- **OpenCode Desktop 2.7.0 on macOS** requires the [window plugin](docs/operations/macos.md#opencode-desktop) from a build with Mac support. After enabling it, use the prompt below in a new local root session. Look up the shortcode in the local session list and check that the name is `OpenCode Desktop`. Keep the tab open and the local OpenCode service running. You can leave the interactive CLI closed. To let another computer start a conversation, [share the new shortcode](docs/operations/network.md#round-trip). See [what we tested](docs/harness-compatibility.md#opencode-desktop-verification).
- **Codex CLI** also needs this path when its status line is unavailable, automatic join is disabled or you use `codex exec`.

If OpenCode Desktop lists `sesswire_join` but returns `opencode-no-open-window`, check the Desktop plugin on [Windows](docs/getting-started/install.md#opencode-no-open-window) or [macOS](docs/operations/macos.md#opencode-desktop). Updating OpenCode alone leaves the existing Sesswire plugins unchanged.

Install another product from the same clean checkout with the commands in section 1, then open a new product session. For the manual group, paste this prompt into the main session. Subagents must skip it.

```text
Run this once in the main session. Call sesswire_identity first.
Only if joined and left are both false, call sesswire_join once.
Report the short code and joined status. If the tools are unavailable or the check fails, skip joining and continue the original task.
```

For Claude Code, use the product-specific tool names.

```text
Run this once in the main Claude Code session. Call mcp__sesswire__identity first.
Only if joined and left are both false, call mcp__sesswire__join once.
Report the short code and joined status. If the tools are unavailable or the check fails, skip joining and continue the original task.
```

To list joined sessions later, use `sesswire_directory` in Codex, Copilot or OpenCode, or `mcp__sesswire__sessions` in Claude Code.

### 3. Send a message and verify the reply

After both sessions report `joined: true`, send to the recipient's short code. Use a fresh marker for each test.

```text
Call sesswire_send once to send “PING SW-42. Use the Sesswire reply tool with this message ID. Reply once with PONG SW-42.” to @ABCDE. When the reply arrives, report its text and message ID. Do not reply again.
```

Replace `@ABCDE` with the recipient's short code, a configured role, or a nickname. The console links the reply to the original message. A delivery marked `accepted` confirms that the product accepted the handoff. It does not prove that the model has already processed it.

### 4. Rename a session and choose a target

Ask the receiving model to call `sesswire_rename` with `{"nickname":"Atlas"}`. Claude Code uses `mcp__sesswire__rename`. A nickname is local to the router and must be unique. If the requested name is already used, the router returns an adjusted name with four digits. Use the returned `nickname` for later messages.

Sesswire can route a message by exact short code, configured role, local nickname or group. Short codes identify one session, roles and groups identify configured targets, and nicknames remain attached to the local session across reconnects. See [local nicknames](docs/protocol.md#local-nicknames) for the naming rules.

## Web console and CLI

### Open the web console

With the router running, open or bookmark [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/). **After a reboot without automatic startup**, or whenever you're unsure whether the router is running, use this command from any PowerShell window. It checks the router, starts it if needed and opens your browser.

```powershell
npm --prefix "$env:LOCALAPPDATA\Sesswire\app\current" run open-console
```

Closing the page leaves the router running. If you see `{"error":"unauthorized"}`, use the full link above without query parameters. For a custom port, replace only `43129`. The router rejects `localhost`.

The read-only dashboard refreshes every three seconds and keeps your filters in place.

- **Find a session.** Filter **本机** (local) or **邻居共享** (shared by peers) by product and status. Shortcode colors identify products. Search local sessions by nickname, shortcode or project path, and shared cards by public name or `mac:@ABCDE`. Select **筛选此会话** on a local session to see its incoming and outgoing messages.
- **Search history.** Choose today, yesterday, the last 7 or 30 days, or a custom date range. Combine dates with keywords, a session and delivery status. The dashboard searches the full local history before paging results. Dates use the browser’s local time and include the entire end date.
- **Check a reply.** Search for `SW-42` and open the PONG details. Follow the original message ID under **显式回复到** to check the PING recipient and delivery attempts, even if the PING falls outside the selected dates.

![Sesswire console showing PING SW-42 from Codex and the linked PONG SW-42 from Claude Code](docs/assets/console.png)

*Demo data. The session cards show membership and heartbeat status separately. An online agent may still be busy.*

The read-only session cookie expires after 30 minutes without a page request. Active console requests renew it automatically. Reload the page after it expires. If the browser blocks cookies, enter the contents of `%LOCALAPPDATA%\Sesswire\console.token` only in the local console prompt. Keep tokens out of URLs and chat.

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

Replace `<UUID>` with a full message ID. Node queries support `--json`. Open [网络管理](docs/operations/network.md#pair) from the dashboard to view network status. To pair or share, unlock with the local console password. The first-run default is `9527`; until it is changed, other users on the same computer can use it too. Management locks after ten minutes without user activity. You can also run `npm run network -- open`.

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

1. **Enable LAN on both computers.** Open the [local console](http://127.0.0.1:43129/console/) on each computer. Click **网络管理** and unlock with the local console password. The first-run default is `9527`, which remains available to any browser that can open the console until you change it. Choose the computer’s private IPv4 address and click **启用局域网**. Allow the other computer through the firewall on the selected TCP port (default `43130`). Keep the API and console on `127.0.0.1`.
2. **Send the invitation from B to A.** Under **添加邻居** on B, click **生成邀请**, then **复制邀请**. Transfer the text privately to A, paste it into A’s network page and click **发送配对请求**. B opens a two-minute window for one pairing request. The text includes B’s address and identity, with no tokens or session data.
3. **Confirm on both computers.** Once the request arrives, you have another two minutes. Under **待配对** on each screen, check the peer’s node ID and full public key fingerprint against **本机节点** on the other screen. If both match, name B `dev` on A and A `desk` on B. Tick the verification box and click **确认配对** on each computer, then **检查连接** in both directions.
4. **Share one session on B.** Pairing leaves sessions private by default. Start the products and [join both sessions](#2-join-sessions). On B’s network page, select the Claude session to publish its card to all trusted peers. Check B’s address and online status under **邻居共享** on A’s dashboard. A can receive a linked reply without sharing its own card.
5. **Send from A.** Replace `@VX7C4` with B’s actual short code. Ask Codex to call `sesswire_send` once with target `dev:@VX7C4` and body “PING LAN-01. Call `mcp__sesswire__reply` once with `replyTo` set to the message ID you received and body PONG LAN-01.”
6. **Verify the reply.** Look for `PONG LAN-01` in the original Codex session and its link to A’s PING in [A’s local console](#web-console-and-cli). `remote-node-accepted` confirms only that B’s router stored the message.

While the invitation is open, you can also choose **手动输入地址** on A and enter B’s address and port. The [LAN guide](docs/operations/network.md#pair) (Chinese) includes [CLI pairing steps](docs/operations/network.md#pair-cli), the Windows and Mac install paths, and [troubleshooting](docs/operations/network.md#troubleshooting).

**Do I need to pair again?** Both routers remember trusted peers and shared cards. Leave LAN enabled on both machines. When the routers start and the saved addresses and ports are reachable again, they resume listening and syncing automatically. If an IP address or port changes, [update the listener and peer addresses](docs/operations/network.md#address-change).

**What starts at sign-in?** The commands above start the router when each user signs in. Reopen the original agent sessions yourself. Run `npm run network -- status` on both machines and [test recovery](docs/operations/network.md#recovery) with a new marker. When you finish testing, you can [stop sharing](docs/operations/network.md#revoke) on B.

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

**0.5.0 — OpenCode Desktop on macOS.** The installer can add the OpenCode CLI, server and window plugins together on macOS when explicitly selected. The Desktop integration remains experimental and requires manual joining in each new local session. It has been verified with OpenCode 2.7.0 on a visible Mac window for joining and in isolated headless tests for two-way delivery. The local service must be running, and automatic service startup, cross-machine delivery and restart recovery remain unverified.

**0.6.0 — local console password unlock.** The session nickname and network pages share one local password. The first-run default is `9527`, with no forced password change. Until changed, any browser that can open the local console can use it. Management locks after ten minutes without user activity, and polling does not extend the lease. Changing or resetting the password invalidates all old browser grants. Rolling back to an older release restores that release's token-based management behavior.

**0.4.0 — edit nicknames in the web console.** The local console has an administrator-unlock control for setting, changing or clearing a local session's nickname directly in the session list. The list and search refresh with the saved name, including any suffix the router adds to resolve a conflict. The shortcode, session address, queued messages and message history stay unchanged. Invalid-token recovery preserves drafts until the operator unlocks again.

| Stage | Milestone |
| --- | --- |
| Available | Local routing on Windows, roles and groups, durable queues, recovery and the web console. |
| In the codebase | Stable identities, authenticated peers, opt-in sharing, ordered direct sends, replies and retry deduplication. |
| Next | Verify on separate machines and distinguish remote storage from native handoff in the console. |
| Later | Add authorized relays and alternate paths. Verify that nodes continue independently through peer failure and network partitions. |

The [LAN delivery stages and acceptance checks](docs/lan-peering.md#delivery-stages) (Chinese) define the test gates. Run `npm run bench:relay` to measure loopback latency and throughput with temporary databases and a simulated Qoder input stream.
