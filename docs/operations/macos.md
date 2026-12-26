# 在 macOS 前台运行 Sesswire（待实机验证）

以下步骤用于在一台 Mac 上启动本机路由器，让 Codex CLI、Claude Code 和 GitHub Copilot CLI 互发消息。**前台启停、浏览器访问和三个产品的原生接入都待实机验证。** 每台机器使用自己的数据库、节点身份和凭据，准备第二台 Mac 时无需复制其他机器的数据目录或令牌。

## 1. 启动路由器

准备 Node.js 24、npm 和一份完整的 Sesswire 仓库。确认要接入的产品已安装、能从终端启动并能正常对话。以下命令使用 zsh，每个终端都从含有 `package.json` 的仓库根目录开始。

在第一个终端运行以下命令。首次安装或依赖变更时执行 `npm ci`，平时启动只需最后一行。

```sh
node --version
npm ci
npm run supervisor
```

看到 `Sesswire router healthy at http://127.0.0.1:43129` 后保持这个终端打开。在第二个终端运行 `npm run status`，核对节点 ID 和会话数。也可以在浏览器打开 `http://127.0.0.1:43129/console/`，保留地址中的 `127.0.0.1`。首次运行时会话列表为空是正常的。

如需换端口，先在每个终端执行 `unset SESSWIRE_URL` 和 `export SESSWIRE_PORT=43130`，再启动路由器和客户端。浏览器地址也要换成相同端口。

## 2. 确认数据目录

macOS 默认使用 `~/Library/Application Support/Sesswire`。若另一台机器运行 Linux，默认目录为 `~/.local/share/Sesswire`，设置了绝对路径的 `XDG_DATA_HOME` 时改用 `$XDG_DATA_HOME/Sesswire`。

这两个平台都优先使用各自的新目录。若新目录不存在而旧目录 `~/AppData/Local/Sesswire` 已存在，继续使用旧目录。Sesswire 不会自动移动、合并或删除数据。

如果设置了非空的 `LOCALAPPDATA`，所有平台都优先使用 `$LOCALAPPDATA/Sesswire`。请让路由器、CLI 和产品终端使用相同的设置，数据目录放在仓库之外。下列命令只显示实际目录路径。

```sh
node --input-type=module -e 'import { localPaths } from "./src/runtime/config.js"; console.log(localPaths().root)'
```

数据库 `router.sqlite` 含消息正文。macOS 新建数据目录的权限为 `0700`，新建凭据文件为 `0600`。已有目录的权限保持不变。若启动时提示组成员或其他用户可访问，请先检查该目录的所有者和访问权限，再决定是否收紧。

## 3. 在每个产品终端读取本机令牌

每个产品使用独立终端。先在该终端粘贴下面的函数，再执行第 4 节对应的命令。函数沿用路由器的目录选择规则，从 `router.token` 读取适配器凭据，只把它传给本次启动的产品及其子进程。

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

需要支持 `queue` 的 Codex CLI。以下命令只为本次会话启用 MCP。适配器在 macOS 上默认调用 `codex`。若需指定其他可执行文件，先把 `CODEX_COMMAND` 设为它的绝对路径。使用自定义 `CODEX_HOME` 时也要把它传给 MCP，以便入站消息找到相同的原生会话。

```sh
export CODEX_COMMAND="${CODEX_COMMAND:-codex}"
mcp_args=$(node -p 'JSON.stringify([require("node:fs").realpathSync("src/adapters/codex-mcp.js")])')
mcp_env="'SESSWIRE_URL','SESSWIRE_TOKEN','SESSWIRE_NAMESPACE','CODEX_COMMAND'"
if [[ -n "${CODEX_HOME:-}" ]]; then
  mcp_env+=",'CODEX_HOME'"
fi
run_sesswire_client "$CODEX_COMMAND" -a on-request \
  -c "mcp_servers.sesswire.command='node'" \
  -c "mcp_servers.sesswire.args=$mcp_args" \
  -c "mcp_servers.sesswire.env_vars=[$mcp_env]" \
  -c 'mcp_servers.sesswire.required=true'
```

在 Codex 中请模型调用 `sesswire_identity` 和 `sesswire_join`，报告短码和加入状态。

### Claude Code

使用能加载本地插件和 JavaScript Hook 模块的 Claude Code。

```sh
run_sesswire_client claude --plugin-dir "$(pwd -P)/src/adapters/claude-code"
```

在 Claude Code 中请模型调用 `mcp__sesswire__join`，报告短码和加入状态。

### GitHub Copilot CLI（实验性）

需要支持扩展的 Copilot CLI。插件通过相对路径加载仓库中的共享客户端，请保留完整仓库结构。

```sh
run_sesswire_client copilot --experimental --plugin-dir "$(pwd -P)/src/adapters/copilot"
```

确认扩展启动后，请模型调用 `sesswire_join`，报告短码和加入状态。

## 5. 验证往返并停止

把 `@ABCDE` 换成 Claude Code 或 Copilot 的实际短码，在 Codex 中输入以下请求。

```text
调用一次 sesswire_send，target 为 @ABCDE，body 为“PING MAC-01。请用 Sesswire 的回复工具关联本条消息，只回复一次 PONG MAC-01。”收到回复后报告正文和消息 ID，不再回信。
```

Claude Code 使用 `mcp__sesswire__reply` 的 `replyTo`，Copilot 使用 `sesswire_reply` 的 `message_id`，均填原消息 ID。用网页控制台或以下命令检查会话、消息和回复关系。投递状态 `accepted` 仅表示原生入口已受理，还要确认 Codex 实际收到关联的 PONG。

```sh
node src/cli/index.js sessions
node src/cli/index.js messages --limit 20
```

结束时先退出产品会话，再在第一个终端按 **Ctrl+C**，等待命令返回。重新执行 `npm run supervisor` 应能用原目录和端口启动，这一步也待实机验证。

macOS 暂不支持后台启动、开机自启、`npm run setup`、`npm run start:background`、`npm run stop` 或 `npm run open-console`。本指南只涵盖同机通信，跨机配对和投递另行验证。
