# Windows 原生接口验证记录

- 日期：2026-12-16；本机时区 Asia/Shanghai，UTC+08:00。
- 状态：本地协议探针通过；原生身份与模型收发尚未证实，等待独立测试 profile 登录。
- 代码：`probe/native-interfaces`；基础探针提交 `f6bb9c2`。
- 范围：本地协议、自检、CLI 配置解析、CC 插件静态校验与认证状态预检。没有运行模型会话。

## 1. 环境与隔离

| 项目 | 本机观察 |
| --- | --- |
| Codex CLI | 0.177.4 |
| Claude Code | 2.1.335 |
| Node.js / npm | v24.0.2 / 11.3.0 |
| PowerShell | 7.6.11 |
| MCP SDK | @modelcontextprotocol/sdk 1.32.2，精确固定并保存 lockfile |

使用一次性目录，不读取或复制现有凭证、历史会话或 transcript，不向当前工作会话发送测试消息。测试命令在各自子进程中设置 `CODEX_HOME` 或 `CLAUDE_CONFIG_DIR`；独立认证检查清除了五个显式认证环境变量，只保存登录布尔状态与退出码。

本轮准备目录：

```text
C:/Users/odison/AppData/Local/Sesswire/native-probe/8fa86e93f9c44170aaa261b8a66e1d94
```

此目录内有 `workspace`、`codex-home`、`cc-config`、独立的 `mcp-a.json` / `mcp-b.json` 和 `prepared.json`。A/B 使用相同测试工作目录及产品配置空间，Channel 日志与 ready 文件分开。

## 2. 已运行的本地检查

| 检查 | 实际结果 | 能证明的范围 |
| --- | --- | --- |
| 四个 .mjs 的 `node --check` | 退出 0 | JavaScript 语法 |
| `npm ls --depth=0` | 退出 0；唯一直接依赖为 SDK 1.32.2 | 固定依赖已安装，无意外自身依赖 |
| Codex 合成协议 smoke | PASS，退出 0，8 条允许字段记录 | 原始信封读取、逐请求身份、冲突拒绝、等待边界与 EOF 退出 |
| Channel SDK/HTTP smoke | PASS，退出 0，2 条记录 | HTTP 边界、MCP notification 形状、明确 unknown 回执与自然退出 |
| 临时配置 `codex mcp get sesswire_probe --json` | 退出 0，Node、脚本及日志参数符合准备目录 | 原生 CLI 正确解析配置；没有启动 agent 或调用工具 |
| `claude plugin validate <cc-mod> --json` | 退出 0，`success: true` | 安装版本识别插件、hook 与所用 API；未执行 mod |
| PowerShell 7.6.11 / Windows PowerShell 5.1.19041.6456 | 两个脚本解析均通过；8 个参数的 Node 往返均通过 | JSON、空格、引号、空字符串和尾部反斜杠在启动辅助函数中保持原值；未启动产品 |

根代理独立运行的 Codex smoke 证据目录：

```text
C:/Users/odison/AppData/Local/Temp/sesswire-codex-smoke-DFz1g1
```

日志时间为 2026-12-16 22:00:18 至 22:00:19（本机时间）；合成最大等待结束后退出。实测默认等待约 1016 ms，最大等待约 5017 ms；零等待、负数、非整数、超范围参数均有明确检查。root 和 params 的相同身份合并，任意允许字段冲突时所有身份失效。一个 MCP 进程内不同请求的合成 thread ID 保持区分。该结果不证明 Codex 运行时会发送这些字段。

根代理独立运行的 Channel smoke 证据目录：

```text
C:/Users/odison/AppData/Local/Temp/sesswire-channel-smoke-uuD2JT
```

marker 为 `sesswire-smoke-1`；两条日志在 2026-12-16 22:00:19 记录 `http-ingress` 和 `channel-transport-write`。MCP 客户端确实收到了指定 notification。HTTP 202 明确返回 `evidence: transport-write`、`native_receipt: unknown`。没有 `model-observation-tool`，没有 Claude Code 模型参与。

Channel smoke 同时检查 Origin、错误 Host/端口、错误路径、非法 JSON、无效 marker、正文和字节上限。正常关闭 stdin 后，子进程自然退出，SDK 没有通过 SIGTERM/SIGKILL 掩盖退出问题，进程与监听端口均消失。独立代码审查还验证了 15 次启动立即 EOF，以及 Codex 五秒等待中 EOF 的自然退出。

CC 静态校验识别 `session.start`、`tool.call{tool=mcp__sesswire-probe__identity}`、`$.session.id` 和 `$.tool.register`。校验有未填写作者的 manifest 警告；目录发布检查还有 LICENSE_MISSING 和 ICON_MISSING 诊断。本轮只本地加载实验插件，未提交插件目录，未选择项目许可证。校验另提示 gating hook 没有 `.catch`；探针身份读取失败应暴露失败，不返回猜测身份。

## 3. 执行中确认的差异

1. `CODEX_HOME` 放在系统 TEMP 时，安装版本警告无法创建 helper binaries。因此原生测试根目录改到 LOCALAPPDATA 下的独立路径。合成 smoke 的证据文件仍可放 TEMP。
2. 本机无参数 `npm install --prefix ...` 曾从仓库根解析 package；随后修正为显式安装固定 SDK。最终 package 和 lockfile 无 self、file 或 link 依赖。使用说明保存了实际成功的命令。
3. CC mod 回调使用官方的 `($, event, next)`；注册工具使用顶层 `isReadOnly`。前期复核中曾提出不同签名，后经官方示例交叉核对撤回，实际代码使用上述签名。
4. 开发 Channel 标志不在公开 help 中；只有真实交互加载才能验证其版本、账号及组织策略条件。没有以 `-p` 替代该测试。

## 4. 认证阻塞与未验证项

2026-12-16 22:09:29，本轮 LOCALAPPDATA 准备目录中的认证状态检查：

| 产品 | 命令 | 结果 |
| --- | --- | --- |
| Codex | `codex login status`，临时 CODEX_HOME | 退出 1，Not logged in |
| Claude Code | `claude auth status --json`，临时 CLAUDE_CONFIG_DIR | 退出 1，loggedIn=false |

仅过滤后的检查结果写到准备目录的 `auth-preflight.json`；未保存认证响应、账号信息或 token。

以下全部为 **unproven**，不能从本地自检推导通过：

| 原生场景 | 当前证据缺口 |
| --- | --- |
| Codex 逐调用身份 | 尚未观察真实工具调用的 threadId/sessionId |
| 两个 Codex 同目录不串线 | 尚未建立两个独立交互会话 |
| Codex 空闲、忙碌、离线 queue | 未向任何真实 UUID 投递；没有原生队列受理或读取时间 |
| Codex 明确 resume | 未验证身份延续和离线队列消费 |
| CC identity mod 实际调用 | 静态识别不等于运行，未生成并核对本次运行时类型 |
| CC /clear、resume、reconnect | 未观察当前 ID 变化与延续 |
| CC 开发 Channel 可用性 | 未完成交互确认、账号或组织策略检查 |
| CC 空闲、忙碌、双会话、退出 | 未观察终端显示或模型调用 observe |
| 未配置的已打开会话热接入 | 未验证原生配置加载或重连要求 |
| Codex ↔ CC 单播往返 | 尚未实现路由核心或运行往返 |

## 5. 继续执行

使用[探针说明](../../../tools/native-probe/README.md)在两个新的 PowerShell 中分别设置本轮测试配置目录并正常登录。登录后按同一说明启动 A/B、取得真实 ID，再逐项运行计划中的有界实验。需要保留用户完成原生登录、目录信任及 Channel 确认的交互步骤。

身份、原生入站及同目录双会话条件成立之后，再写最小单播往返实现计划。当前不选定正式路由核心的框架，不把实验启动辅助脚本当成用户必须使用的入口。
