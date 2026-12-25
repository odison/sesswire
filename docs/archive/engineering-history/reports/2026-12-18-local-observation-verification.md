# 2026-12-18 本机观测与正式适配器演示

## 本机观测

只读网页与 CLI 已共用 `POST /v1/observe`。观察凭据 `console.token` 与适配器凭据分离，node ID 持久保存；查询按心跳租约计算在线状态，不刷新租约或接管绑定。当前只监听本机 loopback，短码只在本节点有效，尚无跨机器 peer 协议。

本机观测阶段最终检查点的 `npm test`：**71 tests、71 pass、0 fail、0 skip**，包含演示路由器退出回归。独立规格审查与后续质量审查覆盖观测实现；质量审查另行运行 observation、observation-server、CLI 与 main 的 20 项测试，全部通过。后续本机恢复改动的验收单独记录。

审查发现并修复了同毫秒记录按随机 UUID 排序的问题。消息与尝试现在以 SQLite `rowid DESC` 处理相同时间戳的先后，回归用文件数据库、反向 UUID、相同时间戳和重新打开数据库验证最近消息及最近 100 次尝试。当前应用不删除或重建这两张历史表；直接在外部重建数据库的顺序语义不在此保证内。

独立浏览器实测使用临时内存 Store/Router，与真实产品演示分开：

- 390 × 844 窄屏的认证、列表及长正文/路径/evidence 详情均无页面横向溢出；1440 × 1000 使用双列布局。
- 显式回复可跳转原消息并移动焦点；收起详情会清空选中状态。脚本文字按原文展示，没有执行。
- fragment 引导认证后地址栏立即清除 fragment；输入框、localStorage、sessionStorage 与 cookies 无残留凭据。
- 无效 token 显示中文错误并停止轮询；断开清空列表与详情，并将焦点移回认证框。
- 断开期间迟到的请求响应不能恢复旧数据；断开及重新加载后不再发观察请求。
- 手动刷新为一个请求，后续约三秒发一个自动请求。此前独立检查覆盖断线保留旧内容、恢复及不重叠轮询。

临时浏览器服务 PID 46388 已停止，11984 端口监听已关闭，fixture 已删除。截图保存于工作区外层 `.codex/console-mobile-overview.png`、`console-mobile-detail.png`、`console-mobile-invalid-token.png` 与 `console-desktop-regression.png`。这些是合成数据 UI 验证，不作为原生通信证据。

## 真实产品演示检查点

本轮使用 `tools/probes/native/formal-demo.mjs` 创建全新一次性工作区并启动独立路由器。继承用户已配置的产品 profile/provider；未读取或改写 provider 凭据，未向已有工作会话发送测试消息。启动器已将 Codex MCP 的环境变量名单从所有继承变量收紧为 `SESSWIRE_URL`、`SESSWIRE_TOKEN`、`SESSWIRE_NAMESPACE`、`CODEX_COMMAND`，并在已设置时保留 `CODEX_HOME` 这个本地状态目录定位值。

运行根目录：`%LOCALAPPDATA%/Sesswire/native-probe/formal-b3366bf8-daf1-4fcc-a82f-3d49be5e8a36`。命名空间为 `formal-demo-33139a82-91aa-40f2-b124-29feb4aae614`，临时服务地址为 `http://127.0.0.1:10763`。

| 项目 | 实际观察 |
| --- | --- |
| Codex 新会话 | 原生 ID `01a28891-1657-76a0-a4bb-9e1d74197d47`，短码 `@W92XG`；真实调用 identity 与 join，joined=true |
| Claude Code 新会话 | 原生 ID `776ca0f6-27f9-43f0-8482-9418d856c562`，短码 `@GCK52`；真实调用 mod join，joined=true |
| 发送 | Codex 真实调用 `sesswire_send`，目标 `@GCK52`；本地受理于 `2026-12-18T10:06:08.917Z`，消息 ID `15d33d8e-6b46-4f5a-8c36-8f11ce2bf47f` |
| 投递尝试 | `2026-12-18T10:06:09.700Z` 开始一次尝试 `c6ffb0a6-0987-4649-8d18-8d205b9e0967`；初期为 unknown / dispatch-started，最终于 `2026-12-18T10:14:12.765Z` 返回 accepted / native-submit-accepted，attemptCount 始终为 1 |
| Claude 原生界面 | 显示 `Prompt from the sesswire plugin`、上述同一消息 ID、来源 `@W92XG` 及原始 challenge 正文 |
| 模型与显式回复 | Claude 当前中转请求出现 `502 previous_response_id requires an OpenAI API-k…`，后续还有 502/503 upstream temporarily unavailable / timeout 并由产品自动重试；最终仍无显式回复、无反向投递 |

以上证实真实发送、固定目标路由、Claude 原生界面收到插件 prompt，以及原生入口明确受理。**尚未证实完整 Codex ↔ Claude Code 往返，也未证实 Claude 模型已读或完成。** 路由器未重复投递。原生 `prompt.submit` 尚未返回时控制台保留 unknown，取得原生返回后才记录 accepted。

根代理另用真实演示服务打开网页，核对 2 个已加入/心跳在线会话、1 条消息、unknown=1、attemptCount=1 和精确消息详情；fragment 已清除、认证输入为空、页面无横向溢出。截图为外层 `.codex/console-native-delivery.png`。原始路由记录由演示 `status` 命令写入本次根目录的 `route-evidence.json`，不能用 UI 合成数据替代它。

截图保存于最终原生结果返回前，unknown 是当时状态；最终记录以 `route-evidence.json` 的 accepted 为准。此诊断快照中的 session.online 是数据库原始标记，并非经过租约计算的实时进程状态，用户应通过网页或 `/v1/observe` 查看有效在线状态。独立证据审查核对了消息、单次尝试、accepted 时间和零回复，并重跑 20/20 项观测相关测试。

两产品已通过原生 `/exit` 正常退出：Codex PID 31876 于 `2026-12-18T10:17:17.754Z`、Claude PID 45100 于 `2026-12-18T10:17:33.696Z`，退出码均为 0。受阻演示没有自动重发 Sesswire 消息；Claude 产品内部的模型请求重试与路由投递次数分别计算。部分终端输出保存在本次根目录 `native-terminal-excerpts.json`，该文件明确标记并非完整 transcript。

临时路由器已关闭端口并保存 `routerStoppedAt=2026-12-18T11:06:28.549Z`。当时残留的 stdin 引用曾阻止进程自然退出；核对 owned PID 后已停止该进程。启动器现于关闭时暂停 stdin，新回归在保持父端 stdin 管道打开的情况下触发 SIGINT，确认自然退出 0、停止时间已保存、HTTP 不再可达。修复另用全新临时 serve 验证 EOF 退出，未启动产品会话。
