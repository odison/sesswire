# Sesswire 本机恢复验证记录

日期：2026-12-20。工作区 `H:\work\plugins\sesswire`，Windows，Node.js v24.0.2。当前分支 `probe/native-interfaces`，工作树改动保留，未提交或发布。

## 已实现

- SQLite schema v3；v1/v2 原数据迁移保留身份、短码、消息、回复和历史尝试。WAL 与同步 FULL 显式设置；不把这一设置描述为修复此前已证实的数据丢失。
- 消息和固定接收方提交后才确认受理。相同发送 ID 幂等；存储失败不能返回受理成功。
- claim/start/result 两阶段交接。claim 绑定具体 bindingId/generation/requestId，阻止迟到请求使用替换后的连接。prepared 可在退出或绑定替换后恢复；started 不自动重发。
- 原 runtime 可在租约失效后补报原尝试。已报告结果仅允许相同内容重试，包括 unknown；错误 runtime 和矛盾结果被拒绝。直接 dispatcher 的持久化错误不会伪装成原生调用错误。
- Codex、Claude 适配器保留精确交接和待确认结果；过期重连保留成员选择与短码，不抢占有效 runtime。Claude clear/end 的异步身份、迟到启动回执和提交结果不会复活旧身份。
- 数据目录的路由锁与独立守护锁。可选 supervisor 仅管理自己创建的子进程，等待其 IPC ready 后才探测；退出/无响应触发有上限的退避重启，正常停止不再重启。
- Windows 自动分配端口可能落入 Fetch 拒绝范围；随机监听避开这些值，固定配置提前拒绝。复现中本地 10080 监听未收到请求，Fetch 返回 bad port；无法据此断言此前未记录端口的一次失败具有同一原因。
- 含 NUL 或孤立代理项的文本在受理前拒绝，避免 SQLite/UTF-8 往返截断或改写。正文限制仍为 16,384 UTF-8 字节。

## 验证

静态说明与文档更新后重新运行完整 `npm test`，退出码 0：121 tests，121 pass，0 fail，0 cancelled，0 skipped，耗时约 24.4 秒。`git diff --check` 退出码 0；Git 仅提示若干现存文件会按仓库 autocrlf 规则转换行尾。

测试涵盖 lost claim/start/result response、租约过期、迟到旧请求、显式退出再加入、会话 clear/end、未知结果不重放、迁移回滚、目录双实例、启动失败释放锁、无响应子进程、正常关闭、退避取消、重启额度耗尽及恢复。SQLite experimental warning 为本机 Node 24 的已知提示。

集成演练使用真实 supervisor、HTTP、SQLite 文件、正式 Codex MCP 和 Claude mod 适配器；仅产品宿主接口与原生入口模拟。先接受两条消息，在第一条 Claude 原生回调结束前 SIGKILL 所属路由进程，等确切退出事件后注入两次结果传输失败，再恢复真实 HTTP。验证第一条只补报同一结果、第二条继续投递，两条原生 prompt 各一次；Claude 显式 reply 关联原消息，Codex 定向 queue 一次。该用例没有启动或操作真实产品会话。

前一轮 2026-12-18 的 71 项检查是历史观测阶段检查点，与本次 121 项全套检查区分记录。

## 评审与边界

独立规格复核已确认 Claude end/start 回执修复。质量复核提出的迟到 claim、clear 身份查询、NUL 截断及存储异常混淆均已修复并增加回归检查，完整测试通过。最后一次独立复查请求因审查代理上游 503 未返回结果；因此将相关检查视为本地已测试、最终外部复查尚未完成。

真实产品的故障后连续收发与完整跨产品往返尚未验收。2026-12-18 仅证实真实 Codex 发送和 Claude 原生入口受理，当次模型续接受中转服务 502/503 阻塞。CodeBuddy 仍处于已记录的接口探针阶段，本轮没有新增正式适配器。

适配器结果缓存位于进程内；适配器在原生调用后崩溃仍可能留下 unknown。没有原生幂等/查询能力时，不承诺恰好一次投递。当前为单机路由子进程恢复，不覆盖 supervisor 自身故障、Windows 重启、机器或介质故障；没有跨机器复制、自动接管、服务/计划任务安装。健康探测检查事件循环和存储查询，不证明磁盘可写性或模型供应商健康。

本轮故障注入均使用临时目录和 disposable 子进程。保留用户工作树与 provider/relay 配置，没有向现有用户会话投递消息。

## 2026-12-21 恢复演示补充

本次将一次性 Codex → Claude Code 演示的路由恢复步骤加入 Windows 文档：保留原 Codex/Claude 会话和 `$runRoot`，使用 `serve <runRoot> --resume` 恢复同一 loopback 端口、SQLite 数据库、token、namespace 与 node ID，不重新执行产品 `launch`。发送结果不确定时先检查状态与消息记录，避免盲目重发。数据目录锁或原端口冲突时恢复会拒绝启动。

复核发现，旧恢复实现用 manifest 中的 PID 存活检查判断旧路由仍运行；PID 被操作系统复用时会误拒绝恢复。该检查已移除，由长期 SQLite OS 独占锁判定同目录路由是否仍运行，固定端口 bind 负责拒绝端口冲突；manifest PID 仅保留作运行历史。活动路由仍由锁拒绝，PID 被测试进程复用时可成功恢复。没有向 PID 发送信号。

Windows / Node.js v24.0.2 验证：针对恢复的 3 项定向测试通过；全量 `npm test` 通过 **125/125**，0 失败、0 取消；`git diff --check` 退出码 0，只有仓库 autocrlf 行尾提示。PID 复用回归测试先按预期失败，再在移除 PID 判断后通过。真实 Codex 与 Claude 会话跨路由故障后的完整往返仍未验收。尝试真实接入时，Codex CLI 的 Sesswire MCP 首次调用授权只出现在代理 PTY，没有可见桌面窗口；Windows Computer Use 重试两次均报 native pipe unavailable（os error 2）。已按进程启动时间核验并停止该临时 Codex 会话和路由器，隔离证据为 0 sessions、0 messages、0 attempts。未启动 Claude、未发送消息、未修改 provider 配置；已准备新的一次性目录，并由用户从可见 Windows Terminal 启动路由器（`127.0.0.1:8973`）与 Codex CLI；用户提供的 `/mcp` 输出显示 `sesswire` connected（7 tools）。本次状态快照仍为 0 sessions、0 messages、0 attempts，说明尚待 Codex 显式调用身份/加入工具，Claude 未启动。