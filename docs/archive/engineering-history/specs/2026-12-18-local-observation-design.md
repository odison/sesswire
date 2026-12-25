# Sesswire 本机观测与节点边界

用户在讨论网页与 CLI 共用观测接口、每台机器独立节点后，于 2026-12-18 同意继续。本轮实现这一最小本机观测面，同时独立验证真实产品往返；跨机器传输另作下一阶段。

## 范围

网页控制台和精简 CLI 都是路由器的只读客户端，展示会话、消息、显式回复关系及投递尝试。它们不伪装成 agent，不加入通信目录，不决定任务优先级，也不产生发送、重试或会话控制操作。网页用原生 HTML/CSS/JavaScript，不引入前端构建链或额外服务。

每个本机安装持久保存一个随机 node ID，并在观测响应中返回；现有会话 address 和短码不变。短码仍只在本节点有效。未来节点互联用独立协议与认证，当前 loopback 接口继续只监听 127.0.0.1。本轮不实现 peer 连接、发现或多跳。

## 观测接口

`POST /v1/observe` 使用独立的 `console.token`，拒绝适配器 token。该只读 token 在任何适配器操作上都无效。请求为 `{sessionLimit, messageLimit, messageId}`，限制分别是 1–500、1–100，以及 null 或 UUID；默认客户端使用 100、50、null。无额外字段。

响应含 node ID、capturedAt、总数、受限会话列表、最近消息列表、截断标记和可选 selectedMessage 详情。会话含短码、产品、名称、项目、加入状态、根据心跳租约计算的在线状态与 lastSeenAt；不返回 runtimeId、bindingId 或认证信息。消息含原文、发送方、固定接收方、replyTo、时间及逐接收方状态。选中消息时返回最多 100 次尝试及截断标记。观测只读取数据库，租约过期展示不能刷新或接管任何运行时。

网页静态资源在 `/console` 下，以严格 CSP、no-store、nosniff、frame-ancestors none 和 no-referrer 返回。接口严格校验 Host；观测调用允许无 Origin 的本地 CLI 或与当前 loopback 地址完全一致的 Origin。适配器接口仍拒绝所有 Origin，不添加跨域许可。

CLI 的 `console` 命令读取本机只读 token 并打开浏览器，token 放入 URL fragment，网页读取后立即从地址栏清除，只存当前页面内存；不放入查询串、localStorage、请求日志或控制台输出。没有 fragment 时显示密码输入框，关闭页面即断开。自动打开失败时只显示不含凭据的本机 URL。

## 展示与语义

网页每 3 秒刷新一次，无重叠请求；断线保留旧内容并标明最后刷新时间。会话列表和消息列表显示截断提示，消息可展开详情。所有消息、名称和 evidence 通过 textContent 渲染。

`pending` 显示“等待投递”，`accepted` 显示“原生入口已受理”，`failed` 显示“投递失败”，`unknown` 显示“结果未知”。页面明确说明 accepted 不代表模型已读或完成；显式回复是独立消息。在线仅表示适配器心跳租约有效，不推断 agent 忙闲。

CLI 提供 `status`、`sessions`、`messages`、`message <UUID>`、`console`，查询命令支持 `--json`，列表支持有界 `--limit`。默认只查询本机配置；不读取或复制产品凭据。

## 验证

用真实 SQLite 数据验证未加入/离线会话、租约边界、消息回复、各投递状态、尝试和列表上限。HTTP 测试验证两种 token 权限隔离、Origin/Host、字段与 ID 限制、CSP 及静态路径边界。CLI 使用启动后的临时路由器验证输出和失败状态；浏览器实际加载并检查刷新、消息详情与文本渲染。真实 Codex/Claude 演示单独记录，协议测试与模拟数据不计作原生验收。
