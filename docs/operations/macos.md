# 在 macOS 安装和运行 Sesswire

Mac 上的安装、登录自启、Claude Code 接入和与 Windows 的局域网收发已在实机验证。要用 Mac 上的 Claude Code 接收另一台 Windows 电脑的消息，先完成第 1 节，再按[局域网双机联调指南](network.md)配对和共享会话。两端各自保存数据库、节点身份和凭据，切勿互拷数据目录或令牌。

## 1. 安装并启动路由器

准备 Git、Node.js 24 或更高版本及 npm。确认所选产品的 CLI 在 PATH 中，且可以正常对话。**已有实例或数据库**时先看[升级说明](#upgrade)。首次安装请用 Git 克隆，Download ZIP 缺少安装器读取的 Git 信息。已有干净仓库时，直接进入仓库根目录。

```sh
git clone https://github.com/odison/sesswire.git "$HOME/sesswire"
cd "$HOME/sesswire"
node --version
sh ./install.sh --startup --products claude
```

上例只接入 Claude Code。安装器在独立目录执行 `npm ci` 和 `npm test`，通过后切换 `app/current`。`--startup` 会立即启动后台路由器，并设置当前用户每次登录图形桌面时启动。等安装命令成功退出且显示 `Sesswire background service is healthy`，再关闭终端。登录自启只启动路由器，重启后请另行恢复原产品会话。

| 安装时的选项 | 效果 |
| --- | --- |
| `--startup` | 创建或更新当前用户的 LaunchAgent，立即启动并检查健康状态。 |
| `--no-startup` | 移除本安装的登录项，后台服务保持停止。与 `--startup` 互斥。 |
| 两项都省略 | 首次安装只装程序和所选产品，需手动启动。重装、升级或回退时保留已有设置，若已启用登录自启，会刷新并启动服务。 |

首次安装时可替换上例的产品参数。不指定产品时，交互终端逐项询问是否接入。`--non-interactive` 不指定产品时只安装路由器。`--no-auto-join codex` 可关闭 Codex 自动加入。需要在同一台 Mac 验证多款产品时，确认同意启用 Copilot 实验功能后可用 `sh ./install.sh --startup --products codex,claude,copilot --accept-experimental`。选用 `--products opencode` 时要在新的交互式主会话调用 `sesswire_join`。安装器默认要求工作区干净，开发调试可显式用 `--allow-dirty`。

### 检查运行状态

进入安装器输出的 `app/current` 运行目录。以下是默认路径，旧目录或自定义设置见第 2 节。自定义端口时先按下方说明设置环境变量。

```sh
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run service -- status
npm run status
npm run console
```

`Login startup: configured` 表示已保存登录项，`Background service: healthy` 表示后台进程和路由器健康检查均通过。`npm run status` 显示当前节点 ID 和会话数。首次运行时[只读控制台](http://127.0.0.1:43129/console/)的会话列表可以为空。关闭网页不会停服。

0.6.0 起，首页昵称管理和网络管理需要输入本机管理密码。默认密码为 `9527`，修改前任何能打开本机控制台的浏览器都可使用。它是公开默认值，不提供本机多用户隔离。管理授权在 10 分钟没有用户操作后锁定，详见[网络管理](network.md#pair)。

**自定义端口**会写入 `router.json`，由后台启动器、服务管理命令和产品适配器读取。前台 `supervisor` 和查询 CLI 不读取该文件。例如安装时指定 `--port 43131`，请在前台启动、查询或打开控制台前执行 `unset SESSWIRE_URL` 和 `export SESSWIRE_PORT=43131`。浏览器地址也要改用相同端口。

<a id="service"></a>

### 管理后台服务与登录自启

只想改变自启设置时，无需重新安装。在本版运行目录或本版源码根目录执行下列命令。使用安装时的普通用户，保持相同的数据目录。

| 命令 | 效果 |
| --- | --- |
| `npm run service -- enable` | 启动后台服务，并设置以后登录时自启。 |
| `npm run service -- disable` | 停止后台服务，移除登录项。 |
| `npm run start:background` 或 `npm run service -- start` | 启动后台服务。未设登录自启时只在本次登录有效，关闭终端后继续运行。 |
| `npm run stop` 或 `npm run service -- stop` | 本次停止后台服务，保留下次登录的选择。 |
| `npm run service -- status` | 分别检查登录项和后台服务。 |

登录项位于 `~/Library/LaunchAgents/io.github.odison.sesswire.plist`，记录 Node 的绝对路径和固定入口 `bin/mac-supervisor.mjs`。更换 Node 路径后，用新版 Node 重新执行 `npm run service -- enable`。若启动失败，请检查当前用户的图形登录会话、系统登录项设置和端口占用。数据目录中的 `supervisor.log` 和 `supervisor.error.log` 分别记录正常输出和错误。安装器先完成版本切换再启动服务。若此时启动失败，先核对 `app/release.json`、日志和服务状态，排除问题后再启动。

**前台调试**时，先停止后台服务，再在运行目录执行 `npm run supervisor`，保持终端打开。另开终端用 `npm run status` 查询，结束时在原终端按 Ctrl+C。一个数据目录只能运行一套路由器。

## 2. 确认数据目录

macOS 默认使用 `~/Library/Application Support/Sesswire`。若另一台机器运行 Linux，默认目录为 `~/.local/share/Sesswire`，设置了绝对路径的 `XDG_DATA_HOME` 时改用 `$XDG_DATA_HOME/Sesswire`。

这两个平台都优先使用各自的新目录。若新目录不存在而旧目录 `~/AppData/Local/Sesswire` 已存在，继续使用旧目录。Sesswire 不会自动移动、合并或删除数据。

如果设置了非空的 `LOCALAPPDATA`，所有平台都优先使用 `$LOCALAPPDATA/Sesswire`。请让路由器、CLI 和产品终端使用相同的设置，数据目录放在仓库之外。下列命令只显示实际目录路径。

```sh
node --input-type=module -e 'import { localPaths } from "./src/runtime/config.js"; console.log(localPaths().root)'
```

数据库 `router.sqlite` 含消息正文。macOS 新建数据目录的权限为 `0700`，新建凭据文件为 `0600`。已有目录的权限保持不变。若启动时提示组成员或其他用户可访问，请先检查该目录的所有者和访问权限，再决定是否收紧。

`app/versions` 下各版本独立安装，产品配置引用 `app/current`。**请保持安装和数据目录原位**。独立安装成功且没有手工配置引用源码时，可以移动或重新克隆 `$HOME/sesswire`。建议保留源码，方便升级、回退和卸载。`integrations.json` 保存产品选择、自动加入开关和改动记录，`backups/` 保存备份。已打开的会话继续使用原版本，新会话使用当前版本。

## 3. 准备本机凭据

安装器不会写入用户环境变量或把令牌写进产品配置。适配器会自行读取本机凭据，直接运行第 4 节的产品命令即可。

## 4. 接入产品

按产品提示核对工作区、插件路径和工具权限。加入后，确认每个会话都返回自己的短码和 `joined: true`。保持会话打开。

### Codex CLI

需要支持 `queue` 的 Codex CLI。安装器在 `config.toml` 中添加 `mcp_servers.sesswire`，预检通过时还会启用状态栏扩展。交互窗口启动时自动加入和显示身份的效果待 Mac 实机验证。请保持安装与运行时的 `CODEX_HOME` 一致。若需指定其他可执行文件，可将 `CODEX_COMMAND` 设为绝对路径。

```sh
codex -a on-request
```

在 Codex 中先调用 `sesswire_identity` 确认状态。未接入状态栏、关闭自动加入或使用 `codex exec` 时，新会话请手动调用 `sesswire_join`，报告短码和加入状态。

### Claude Code

`--products claude` 仅接入 Claude Code 命令行。要在本分支试用 Claude Desktop，请按 [Cowork 实验插件指南](../experiments/claude-desktop-macos/README.md)手动上传 ZIP。普通 **Chat（聊天）** 暂不支持。

安装器从本地 marketplace 安装插件。请使用能加载本地插件和 JavaScript Hook 模块的 Claude Code。

```sh
claude
```

在 Claude Code 中请模型调用 `mcp__sesswire__join`，报告短码和加入状态。

### GitHub Copilot CLI（实验性）

需要支持扩展的 Copilot CLI。若需启用实验功能，请在安装时确认。首次加载本地插件时仍要按产品提示审批。

```sh
copilot
```

确认扩展启动后，请模型调用 `sesswire_join`，报告短码和加入状态。

<a id="opencode-desktop"></a>

### OpenCode Desktop 2.7.0 稳定版（实验性）

只选过 `opencode` 的用户已有 CLI 和服务端插件。常规升级不会自动加装窗口插件，打开桌面端时也就不会出现它的首次授权提示。**Sesswire 0.5.0 才加入 macOS 窗口插件安装项。** 下列命令需使用 0.5.0 或更新版本。

**需要保持终端打开吗？**　通过窗口插件接入后，无需另开交互式 CLI。保持桌面标签页打开，确保 Sesswire 路由器和 OpenCode 本机服务都在运行。Mac 实机加装后，新会话在可见窗口中加入，本机会话列表显示 `OpenCode Desktop`，已加入且在线。该机的 Sesswire 已配置登录自启，尚未验证桌面端能否自行启动 OpenCode 本机服务。

[无界面 Drive 测试](../harness-compatibility.md#opencode-desktop-verification)预先启动了 OpenCode 本机服务，全程没有打开交互式 CLI。两个桌面会话用本地模拟模型完成了四轮收发和关联回复，还验证了忙时排队、后台标签回复，以及窗口关闭期间的待投消息在重开后仅送达一次。隔离测试也验证了插件的加装、重复配置和单独移除。首次授权时，默认焦点在“稍后”按钮上。

1. 保存工作并用 ⌘Q 退出 OpenCode。已有独立安装时，先按[升级说明](#upgrade)备份并停止 Sesswire 服务。确认同意升级数据库后，使用原来的普通用户，在干净的新版源码根目录执行以下命令。首次安装且没有旧数据库时，省略 `--confirm-upgrade`。

   ```sh
   opencode --version
   sh ./install.sh --products opencode-desktop --confirm-upgrade
   ```

2. 此选项同时安装或核对 CLI 和服务端插件。交互安装时，先选择 OpenCode，再选择桌面插件。安装器会检查 `~/Applications` 和 `/Applications` 下的 `OpenCode.app`。放在其他位置时可直接用上面的命令。
3. 按第 1 节检查 Sesswire 服务。如果安装器没有自动恢复后台服务，在运行目录执行 `npm run start:background`。重新打开 OpenCode Desktop，核对 Sesswire 的插件来源、`process` 和 `server-write` 两项权限，确认后再启用。安装器不会代为授权。
4. 不开交互式 CLI，保持 OpenCode 本机服务运行。在一个新的本地主会话里输入“请调用 `sesswire_join`，再调用 `sesswire_identity`，报告短码、joined 和 online”。两项均为 `true` 后，保持标签页打开，按第 5 节验证收发和关联回复。

**确认会话使用哪个入口**　同一段对话可以在桌面端打开，同时由 CLI 接收消息。在这台 Mac 的 Sesswire 运行目录执行下列命令，按短码找到在线会话，查看该行末尾的名称。

```sh
node src/cli/index.js sessions --limit 500
```

`OpenCode CLI` 表示当前由终端接入，收信时需保持终端会话打开。`OpenCode Desktop` 表示已通过窗口插件接入。验证桌面端独立收发时，请按第 4 步新建会话，避免两个入口同时打开同一会话。

**本机在线，另一台电脑却看不到？**　新会话默认不共享。两台电脑已配对时，在 Mac 的网络管理页解锁，进入「会话目录」→「本机会话」，勾选新短码。该名片会发布给所有已信任的邻居。详见[共享与收发](network.md#round-trip)。

**没有授权提示或出现 `opencode-no-open-window` 时**，先核对窗口插件的两个文件。已有授权时可能不会重复提示。

```sh
plugin="$HOME/Library/Application Support/rune-opencode.stable/plugins/sesswire-desktop"
if [ -n "${RUNE_DIRS_ROOT:-}" ]; then
  plugin="$RUNE_DIRS_ROOT/data/rune-opencode/plugins/sesswire-desktop"
fi
ls -l "$plugin/init.js" "$plugin/plugin.toml"
```

若设置了 `RUNE_DIRS_ROOT`，请让安装器和桌面端使用同一个绝对路径。检查是否使用了稳定版、原来的用户和本机主会话。不要手动删除已登记或自行编辑过的插件。仅撤下窗口插件用 `sh ./install.sh --uninstall opencode-desktop`，CLI 会保留。回退到 0.4.0 时也会先撤下未改动的窗口插件，重新升级后需再次选装。

## 5. 验证往返并停止

把 `@ABCDE` 换成接收会话的实际短码，在 Codex 中输入以下请求。

```text
调用一次 sesswire_send，target 为 @ABCDE，body 为“PING MAC-01。请用 Sesswire 的回复工具关联本条消息，只回复一次 PONG MAC-01。”收到回复后报告正文和消息 ID，不再回信。
```

Claude Code 使用 `mcp__sesswire__reply` 的 `replyTo`，Copilot 使用 `sesswire_reply` 的 `message_id`，均填原消息 ID。用网页控制台或在 `app/current` 目录运行以下命令检查会话、消息和回复关系。投递状态 `accepted` 仅表示原生入口已受理，还要确认 Codex 实际收到关联的 PONG。

```sh
node src/cli/index.js sessions
node src/cli/index.js messages --limit 20
```

如需停服，先退出产品会话。后台运行时执行 `npm run stop`，前台运行时在原终端按 Ctrl+C。跨机时，按[重启与恢复](network.md#recovery)复测原会话的短码和关联回复。

<a id="upgrade"></a>

## 6. 升级、回退和卸载（待实机验证）

**Mac 重装、升级或回退前需要先停服。** 保存工作并备份。后台运行时在本版源码根目录执行 `npm run stop`，前台运行时在原终端按 Ctrl+C。再从源码根目录执行下列操作。升级或回退后，已设置登录自启的服务会重新启动，其余情况按第 1 节手动启动。回退到没有服务命令的旧版本时，仍从新版源码根目录管理服务。重新进入 `app/current`，核对节点 ID、原短码和历史消息，再恢复产品会话验证收发。

- 更新已独立安装的版本时，进入源码目录（示例为 `cd "$HOME/sesswire"`）。用 `git status --short --branch` 确认使用 `main` 且没有未提交的改动，再执行 `git pull --ff-only`。拉取成功且同意升级数据库后，运行 `sh ./install.sh --non-interactive --confirm-upgrade`。安装器在数据库副本上试迁移，保留当前版和上一版。
- 从仓库版首次迁移时，先停止前台进程。若要保留可回退的旧版本，请在升级命令上加 `--previous-commit <完整提交号>`。旧程序须能在不迁移数据库副本的前提下通过试启动。切换中断后，重跑安装器先处理恢复记录。如提示会丢失消息，先保存需要的内容，再决定是否用 `--confirm-message-loss <数量>` 确认。
- 回退用 `sh ./install.sh --rollback`。还原数据库备份可能丢失升级后的消息和其他改动。先核对提示的损失数量，确认愿意放弃这些消息后，才加 `--confirm-message-loss <数量>`，将占位符替换为提示的确切数字。
- 仅撤销 Codex 接入用 `sh ./install.sh --uninstall codex`。撤销全部接入用 `sh ./install.sh --uninstall all`，这也会停止受管后台服务并移除登录项。安装器保留用户后来改过的配置并提示，默认保留程序和数据。
