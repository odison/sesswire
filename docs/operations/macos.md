# 在 macOS 前台运行 Sesswire（待实机验证）

以下步骤用于在一台 Mac 上启动本机路由器，让 Codex CLI、Claude Code 和 GitHub Copilot CLI 互发消息。**前台启停、浏览器访问和三个产品的原生接入都待实机验证。** 每台机器使用自己的数据库、节点身份和凭据，准备第二台 Mac 时无需复制其他机器的数据目录或令牌。

## 1. 安装并启动路由器

准备好 Git、Node.js 24 或更高版本、npm 和完整的 Sesswire Git 仓库。确认三个产品的 CLI 已安装，在 PATH 中且能正常对话。安装流程也**待 Mac 实机验证**。以下示例采用 zsh，在仓库根目录运行，选择三款产品并同意启用 Copilot 实验功能。已有实例请先看[升级说明](#upgrade)。

```sh
node --version
sh ./install.sh --products codex,claude,copilot --accept-experimental
```

不指定产品时，交互终端会逐项询问是否接入和自动加入。`--no-auto-join codex` 可关闭 Codex 自动加入。`--non-interactive` 不指定产品时只安装路由器。安装器默认要求工作区干净，开发调试可显式用 `--allow-dirty`。新版本会在独立目录运行 `npm ci` 和 `npm test`，自检通过后切换 `app/current` 符号链接。重复安装保留已有选择。

第一个终端进入安装器输出的 `app/current` 目录，前台启动路由器。以下是默认路径，使用旧目录或覆盖设置时按第 2 节调整。

```sh
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run supervisor
```

看到 `Sesswire router healthy at http://127.0.0.1:43129` 后保持这个终端打开。在第二个终端进入同一个 `app/current` 目录运行 `npm run status`，核对节点 ID 和会话数。浏览器可打开 `http://127.0.0.1:43129/console/`，请保留地址中的 `127.0.0.1`。首次运行时会话列表为空是正常的。

安装器将端口和命名空间写入数据目录的 `router.json`。命令行环境变量逐项优先，文件中未指定的字段使用默认值，配置错误会报错。前台启动旧版 supervisor 时仍需显式设置自定义端口。如需换端口，安装时指定 `--port 43130`，每个终端先执行 `unset SESSWIRE_URL` 和 `export SESSWIRE_PORT=43130`。浏览器地址也要改用相同端口。

## 2. 确认数据目录

macOS 默认使用 `~/Library/Application Support/Sesswire`。若另一台机器运行 Linux，默认目录为 `~/.local/share/Sesswire`，设置了绝对路径的 `XDG_DATA_HOME` 时改用 `$XDG_DATA_HOME/Sesswire`。

这两个平台都优先使用各自的新目录。若新目录不存在而旧目录 `~/AppData/Local/Sesswire` 已存在，继续使用旧目录。Sesswire 不会自动移动、合并或删除数据。

如果设置了非空的 `LOCALAPPDATA`，所有平台都优先使用 `$LOCALAPPDATA/Sesswire`。请让路由器、CLI 和产品终端使用相同的设置，数据目录放在仓库之外。下列命令只显示实际目录路径。

```sh
node --input-type=module -e 'import { localPaths } from "./src/runtime/config.js"; console.log(localPaths().root)'
```

数据库 `router.sqlite` 含消息正文。macOS 新建数据目录的权限为 `0700`，新建凭据文件为 `0600`。已有目录的权限保持不变。若启动时提示组成员或其他用户可访问，请先检查该目录的所有者和访问权限，再决定是否收紧。

`app/versions` 下各版本独立安装，切换源码分支不会影响它们。`integrations.json` 保存产品选择、自动加入开关和改动记录，`backups/` 保存备份。产品配置引用 `app/current`，安装前会检查同名冲突并用隔离配置验证。已打开的会话继续使用原版本，新会话使用当前版本。

## 3. 准备本机凭据

安装器不会写入用户环境变量或把令牌写进产品配置。配套的适配器改动（1A）合入后，适配器可自行读取本机凭据，直接运行第 4 节的产品命令即可。**在此之前，安装器配置的 Codex MCP 不传递令牌，请等配套改动合入后再验证 Codex 收发。**

若使用尚不能读取本机凭据的 Claude 或 Copilot 适配器，在每个产品终端先进入 `app/current`，定义以下函数。它只向所启动的产品及其子进程传递凭据。用 `run_sesswire_client claude` 或 `run_sesswire_client copilot` 启动。

```sh
run_sesswire_client() {
  (
    set +x
    token_file=$(node --input-type=module -e 'import { localPaths } from "./src/runtime/config.js"; console.log(localPaths().tokenPath)') || exit 1
    IFS= read -r SESSWIRE_TOKEN < "$token_file" || exit 1
    export SESSWIRE_TOKEN
    export SESSWIRE_URL="http://127.0.0.1:${SESSWIRE_PORT:-43129}"
    export SESSWIRE_NAMESPACE=local
    exec "$@"
  )
}
```

保持命令跟踪关闭。不要打印环境变量、把令牌粘贴到聊天或写进仓库、MCP 配置及 shell 启动文件。适配器不需要 `console.token` 或 `admin.token`。如果读取失败，先检查路由器是否已就绪，以及两个终端选中的目录是否相同。

## 4. 接入产品（待实机验证）

按产品提示核对工作区、插件路径和工具权限。加入后，确认每个会话都返回自己的短码和 `joined: true`。保持会话打开。

### Codex CLI

需要支持 `queue` 的 Codex CLI。安装器直接在 `config.toml` 中添加 `mcp_servers.sesswire`，保留 `[features]`、`[tui]` 和注释。当前不设置状态栏，先手动加入。请保持安装与运行时的 `CODEX_HOME` 一致。若需指定其他可执行文件，可将 `CODEX_COMMAND` 设为绝对路径。

```sh
codex -a on-request
```

在 Codex 中请模型调用 `sesswire_identity` 和 `sesswire_join`，报告短码和加入状态。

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

先在第一个终端用 Ctrl+C 停止前台路由器，再回到仓库根目录执行所需操作。升级或回退后，重新进入 `app/current` 并启动 `npm run supervisor`。

- 升级已有实例前，先确认可以停机并备份数据。执行 `sh ./install.sh --non-interactive --confirm-upgrade` 后，安装器在数据库副本上试迁移，保留当前版和上一版。
- 从仓库版首次迁移时，先停止前台进程。若要保留可回退的旧版本，请在升级命令上加 `--previous-commit <完整提交号>`。旧程序须能在不迁移数据库副本的前提下通过试启动。切换中断后，重跑安装器先处理恢复记录。如提示会丢失消息，先保存需要的内容，再决定是否用 `--confirm-message-loss <数量>` 确认。
- 回退用 `sh ./install.sh --rollback`。还原数据库备份可能丢失升级后的消息和其他改动。先核对提示的损失数量，确认愿意放弃这些消息后，才加 `--confirm-message-loss <数量>`，将占位符替换为提示的确切数字。
- 仅撤销 Codex 接入用 `sh ./install.sh --uninstall codex`。撤销全部接入用 `sh ./install.sh --uninstall all`。安装器保留用户后来改过的配置并提示，默认保留程序和数据。
