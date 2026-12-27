# 在 macOS 前台运行 Sesswire（待实机验证）

以下步骤用于在一台 Mac 上启动本机路由器，让 Codex CLI、Claude Code 和 GitHub Copilot CLI 互发消息。**前台启停、浏览器访问和三个产品的原生接入都待实机验证。** 每台机器使用自己的数据库、节点身份和凭据，准备第二台 Mac 时无需复制其他机器的数据目录或令牌。

## 1. 安装并启动路由器

准备好 Git、Node.js 24 或更高版本和 npm。确认要接入的产品 CLI 在 PATH 中且能正常对话。已有实例请先看[升级说明](#upgrade)。首次安装请用 Git 克隆仓库，Download ZIP 缺少安装器读取的 Git 信息。已有干净仓库时直接进入根目录，跳过下面两行。

```sh
git clone https://github.com/odison/sesswire.git "$HOME/sesswire"
cd "$HOME/sesswire"
```

安装流程也**待 Mac 实机验证**。以下示例采用 zsh，选择三款产品并同意启用 Copilot 实验功能。

```sh
node --version
sh ./install.sh --products codex,claude,copilot --accept-experimental
```

不指定产品时，交互终端会逐项询问是否接入。`--no-auto-join codex` 可关闭 Codex 的自动加入选项。`--non-interactive` 不指定产品时只安装路由器。安装器默认要求工作区干净，开发调试可显式用 `--allow-dirty`。新版本会在独立目录运行 `npm ci` 和 `npm test`，自检通过后切换 `app/current` 符号链接。重复安装保留已有选择。

如需接入 OpenCode，可用 `sh ./install.sh --products opencode`。新建交互式主会话后需调用 `sesswire_join` 手动加入。OpenCode 接入也**待 Mac 实机验证**。

第一个终端进入安装器输出的 `app/current` 目录，前台启动路由器。以下是默认路径，使用旧目录或覆盖设置时按第 2 节调整。

```sh
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run supervisor
```

看到 `Sesswire router healthy at http://127.0.0.1:43129` 后**保持这个终端打开**。浏览器可直接访问 [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/)。首次运行时会话列表为空是正常的。关闭网页不会停服。

第二个终端可查询节点 ID 和会话数，或让 `npm run console` 打开浏览器。这两个命令都要求前台路由器已在运行。

```sh
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run status
npm run console
```

**自定义端口时**，安装器将端口和命名空间写入 `router.json` 供适配器读取。前台 `supervisor` 和查询 CLI 不读取这个文件。例如安装时指定 `--port 43131`，请在两个终端启动或查询前都执行 `unset SESSWIRE_URL` 和 `export SESSWIRE_PORT=43131`。浏览器地址也要改用相同端口。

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

## 4. 接入产品（待实机验证）

按产品提示核对工作区、插件路径和工具权限。加入后，确认每个会话都返回自己的短码和 `joined: true`。保持会话打开。

### Codex CLI

需要支持 `queue` 的 Codex CLI。安装器在 `config.toml` 中添加 `mcp_servers.sesswire`，预检通过时还会启用状态栏扩展。交互窗口启动时自动加入和显示身份的效果待 Mac 实机验证。请保持安装与运行时的 `CODEX_HOME` 一致。若需指定其他可执行文件，可将 `CODEX_COMMAND` 设为绝对路径。

```sh
codex -a on-request
```

在 Codex 中先调用 `sesswire_identity` 确认状态。未接入状态栏、关闭自动加入或使用 `codex exec` 时，新会话请手动调用 `sesswire_join`，报告短码和加入状态。

### Claude Code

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

## 5. 验证往返并停止

把 `@ABCDE` 换成 Claude Code 或 Copilot 的实际短码，在 Codex 中输入以下请求。

```text
调用一次 sesswire_send，target 为 @ABCDE，body 为“PING MAC-01。请用 Sesswire 的回复工具关联本条消息，只回复一次 PONG MAC-01。”收到回复后报告正文和消息 ID，不再回信。
```

Claude Code 使用 `mcp__sesswire__reply` 的 `replyTo`，Copilot 使用 `sesswire_reply` 的 `message_id`，均填原消息 ID。用网页控制台或在 `app/current` 目录运行以下命令检查会话、消息和回复关系。投递状态 `accepted` 仅表示原生入口已受理，还要确认 Codex 实际收到关联的 PONG。

```sh
node src/cli/index.js sessions
node src/cli/index.js messages --limit 20
```

结束时先退出产品会话，再在第一个终端按 **Ctrl+C**，等待命令返回。重新执行 `npm run supervisor` 应能用原目录和端口启动，这一步也待实机验证。

macOS 暂不支持后台启动、开机自启、`npm run setup`、`npm run start:background`、`npm run stop` 或 `npm run open-console`。本指南只涵盖同机通信，跨机配对和投递另行验证。

<a id="upgrade"></a>

## 6. 升级、回退和卸载（待实机验证）

先保存工作和备份，在第一个终端按 Ctrl+C 停止前台路由器，再回到**源码目录**执行所需操作。升级或回退后，按第 1 节重新进入 `app/current` 并运行 `npm run supervisor`，核对节点 ID、原会话和历史消息，再开新的产品窗口验证收发。

- 更新已独立安装的版本时，进入源码目录（示例为 `cd "$HOME/sesswire"`）。用 `git status --short --branch` 确认使用 `main` 且没有未提交的改动，再执行 `git pull --ff-only`。拉取成功且同意升级数据库后，运行 `sh ./install.sh --non-interactive --confirm-upgrade`。安装器在数据库副本上试迁移，保留当前版和上一版。
- 从仓库版首次迁移时，先停止前台进程。若要保留可回退的旧版本，请在升级命令上加 `--previous-commit <完整提交号>`。旧程序须能在不迁移数据库副本的前提下通过试启动。切换中断后，重跑安装器先处理恢复记录。如提示会丢失消息，先保存需要的内容，再决定是否用 `--confirm-message-loss <数量>` 确认。
- 回退用 `sh ./install.sh --rollback`。还原数据库备份可能丢失升级后的消息和其他改动。先核对提示的损失数量，确认愿意放弃这些消息后，才加 `--confirm-message-loss <数量>`，将占位符替换为提示的确切数字。
- 仅撤销 Codex 接入用 `sh ./install.sh --uninstall codex`。撤销全部接入用 `sh ./install.sh --uninstall all`。安装器保留用户后来改过的配置并提示，默认保留程序和数据。
