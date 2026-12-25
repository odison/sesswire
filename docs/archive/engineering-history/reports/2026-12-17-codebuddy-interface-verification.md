# CodeBuddy 本机接口验证

日期：2026-12-17。当前只把 CodeBuddy 列为第三个适配器候选；产品 ID 的登记能力与原生双向通信分别验收。

## 本机版本与入口

根代理实际运行 `H:\CodeBuddy CN\bin\buddycn.cmd --version` 与 `--help`，得到 CodeBuddy CN 5.0.0、commit `9268db169f62c1e62a571bbbff9289c0d9e15172`、x64。PATH 中没有独立 `codebuddy` 命令，桌面安装位于 `H:\CodeBuddy CN`。

help 提供 `-n/--new-window`、`--acp` 和 `--cli -- ...`。`--acp` 默认可选择最近窗口，因此 Sesswire 探针必须显式指定一次性工作区，并先用 `-n` 打开该工作区；协议中只创建新会话，禁止按最近窗口/最近会话回退。CLI 的 `--continue` 也可能选择空闲的 IDE 会话，不能作为精确消息地址。

## 三套接口需要分别判断

| 接口 | 已核对的本机契约 | 对 Sesswire 的意义 |
| --- | --- | --- |
| IDE ACP bridge | 指定 cwd 时只匹配该工作区；`session/new` 创建原生 conversation 并返回 ID；`session/prompt` 使用精确 conversation ID，原生发送 intent 为 queue | 候选主动入站通道；不替产品安排执行优先级。response 等待原生 turn 完成，不能据此虚构独立的排队受理回执 |
| IDE 内置 CLI | 支持 resume、MCP 配置、stream-json；拒绝 `--serve`、`--host`、`--port`，`--session-id` 为当前不支持的每会话参数 | 不能照搬独立 CodeBuddy CLI 的 HTTP API 文档 |
| 内置 Agent Harness/mod | 文档提供每次 query 的 `$.session.id()`、HTTP、时钟和 `$.session.append()`；当前 Harness 未装配动态 `tool.register` 和嵌套 `prompt.submit` | Claude mod 不能原样复制。隐藏 user append 是后续轮次上下文候选，不能声称会主动唤醒 |

IDE ACP bridge 的 `session/new` 不转发 `mcpServers` 或 `capabilitiesRoots`。Harness 的公开 ACP v2 提供这些会话配置能力，但它是另一个接口，不能混用其 handshake 或将该能力归给 IDE bridge。内置 CLI 的 `--plugin-dir` 要求 marketplace 并可能写用户级安装配置，探针不使用此参数自动安装插件。

这些结论来自安装包内 `resources/app/extensions/genie/ide-cli/parse-args.mjs`、IDE bridge 实现及 `harness/node_modules/@tencent-ai/agent-harness/docs/in-process.md`、`docs/acp-v2.md`。未读取用户设置中的密钥或历史会话正文，也未修改安装包。官方在线资料是查找入口；本机版本的能力以本次实际契约与原生结果为准。

相关官方入口：[IDE hooks](https://www.codebuddy.cn/docs/ide/Features/Hooks)、[CLI mods](https://www.workbuddy.ai/docs/cli/mods)、[CLI HTTP API](https://www.workbuddy.ai/docs/cli/http-api)。独立 CLI 文档不能替代上述本机差异检查。

## 可重复探针

`tools/probes/native/codebuddy-acp.mjs` 保留可复用的有界 JSON-RPC peer；原生启动路径在最终审查后已关闭。当前运行入口只创建一次性证据目录，记录 `exact-window-readiness-unproven` 和 `nativeProcessesStarted: 0` 后退出 1，即使指定 `--prompt-marker` 也不会启动产品或调用模型。不列举、加载或向现有工作会话投递，不修改 provider、认证、MCP 或插件配置。

```powershell
node tools/probes/native/codebuddy-acp-smoke.mjs
node tools/probes/native/codebuddy-acp.mjs --help
```

探针 JSON-RPC 超时不会自动重发。进程创建和协议成功不等于模型观察；一次性窗口与 ACP 子进程的清理结果分别记录。

2026-12-17T14:55:39.780Z 至 14:56:23.020Z 的首次原生运行：新窗口 launcher 退出 0，但 ACP initialize 等待 35 秒后超时。没有调用 session/new、没有取得会话 ID，也没有调用模型。证据位于 `C:/Users/odison/AppData/Local/Sesswire/native-probe/codebuddy-3dfb6795-4500-4607-9db4-e4f5d846dd60/evidence.json`；本次 workspace 在同目录的 `workspace` 子目录。

首次证据中的 acpExitedAfterEof/acpStopped 均为 false；后续发现 signal 退出时 exitCode 仍为 null，等待逻辑已修正，不能回写首次证据为清理通过。随后仅筛选携带本次唯一工作区参数的 CodeBuddy 进程，返回 0 个可归属进程，没有终止共享 IDE 进程。一次性窗口是否仍存在未确认。根代理通过 Computer Use 尝试读取窗口，重试与重置后均得到 `Computer Use native pipe is unavailable ... os error 2`，因此没有进行窗口输入或批准目录信任。不能把超时归因为已证实的信任提示。

审查另发现：`-n` launcher 退出不保证该窗口 ACP endpoint 就绪；如果紧接着启动 --acp，bridge 自带的自动开窗路径可能使用默认窗口复用策略。因此在取得精确工作区就绪证明前，不继续原生实验；探针要保持关闭此不确定路径，不能靠固定延时宣称隔离。

最终代码已移除原生进程启动分支，解决该隔离问题。另为 stdin 的 EPIPE/error/close 与 stdout 的 error/close 增加有界失败处理，包含真实 Writable 同时触发回调错误和 error 事件的回归测试，避免证据写入前未捕获异常退出。最终协议 smoke 为 5/5；没有重新运行原生探测。

## 精确连接与发送身份的进一步核查

2026-12-17 后续只读检查发现，IDE bridge 的内部 `runIdeAcp(argv, {launchIde:false})` 分支确实支持只附着，但当前安装包的唯一公开调用只传 `argv`，没有可达的 CLI flag 或环境开关。因此不能把这个内部选项写成可用命令行参数。

IDE 扩展在 `~/.codebuddy/ide-acp/<extensionHostPid>.json` 发布本机 IPC 连接元数据，含 `socket/token/cwd/pid/updatedAt`。Windows socket 是 `\\.\pipe\codebuddy-cli-bridge-<UUID>`。直接连该管道只执行一次 `bridge/initialize`，可以核对响应中的 `workspace.folder`，无需列举或加载任何会话。这里的 token 是本机 IPC capability，只在内存用于握手；不是 provider 凭证，不得输出或存入证据。`updatedAt` 在激活与工作区变化时更新，不能当心跳判断离线。只读握手结束时关闭自己的 socket，不结束 IDE 或取消模型。

此契约来自当前压缩安装文件的 0 基字符偏移：`app/out/cli.js` 的 `runIdeAcp` 定义约 270797、唯一调用约 299003、IPC client 约 277752；`extensions/genie/out/extension/index.js` 的 endpoint 发布约 9243519、服务端初始化约 6108038、workspace 响应约 11774297。偏移仅用于复核本次安装版本。原生错误会透传任意 `message/data`，实验探针必须只报告本地固定错误码。

出站调查另发现两个身份空间，不能直接合并：

| 接口 | 实际身份 | 约束 |
| --- | --- | --- |
| stock IDE conversation bridge | ACP `sessionId` 直接取 `conversation/create` 返回的 `conversationId` | 精确入站必须使用此 conversation ID |
| bundled CLI/Harness 的功能 hook | `$.session.id()` 来自当前执行 query 的 runtime session ID | 不能假设与 IDE conversation ID 相等 |
| bundled CLI/Harness 的传统 hook | `session_id` 为 `parentSessionId ?? session.id` | 子 Agent 归根会话，不是任意子会话的独立地址 |

IDE 实现显式维护 `RuntimeSessionBindings` 双向映射，并从 conversation metadata 与 workspace authority 取得可信 runtime ID；缺 metadata 时拒绝猜测。证据位于扩展 `index.js` 字符偏移约 10338129、10287743 和 10288602。公开 conversation bridge 未暴露这个映射。后续适配器必须取得可信映射，或把独立 CLI/Harness 作为独立 namespace 验证；不能从 cwd、UUID 形状、最近会话或 MCP 进程推断。

相同配置的 stdio MCP 可以跨 Harness 会话共享进程，启动环境和 PID 不能证明逐调用发送者。Host-only `codebuddy.ai/mcpRequestMeta` 支持逐调用可信 metadata，但普通用户 MCP 配置不具备该注入能力，也不会自动带原生 session ID。可控 Harness 的候选出站方案是静态工具声明加 `tool.call` 功能 mod，在回调内读取 `$.session.id()` 并返回结果；另一个候选是工作区传统 `PostToolUse` command hook，它实际携带 `session_id/tool_input/tool_response/tool_use_id`，并能通过 `updatedToolOutput` 返回结果。两者都仍需证明 stock IDE 当前执行组件和身份映射。

`capabilitiesRoots` 是可控 Harness 的会话级功能 mod 加载入口，不能归给不转发该参数的 stock IDE ACP bridge。CLI `--plugin-dir` 的 marketplace/user-scope 安装也不能代替临时加载。传统 hook 超时或输出丢失时可能保留旧工具结果，哪怕路由已受理；未来实现必须用可信 runtime 身份与 `tool_use_id` 形成稳定幂等键，结果不确定时记录 unknown，不自动重发。

上述发送契约来自 bundled `docs/in-process.md`、`lib/integration/mcp-request-meta.js`、`session-mcp-view.js`，以及 `cli/dist-server/3558.cjs`、`5737.cjs`、`9835.cjs`。本次未运行这些出站路径，也未读取用户会话或 provider 凭证。

## 只附着探针与真实工作区验证

已新增 `tools/probes/native/codebuddy-attach.mjs` 与 `codebuddy-attach-smoke.mjs`。探针只发现唯一的精确 canonical workspace 活端点，拒绝多个候选、非本机管道、不确定 PID 和非法记录；最多 128 entries、每文件 16 KiB、响应 64 KiB，发现与连接各有 2 秒默认上限。握手只发送一次，返回 folder 再次核对后关闭自己的 socket。错误只输出固定代号；IPC capability 不输出、不复制、不持久化。旧 `codebuddy-acp.mjs` 的自动启动路径继续关闭。

根代理独立验证：核心 `npm test` 49 pass、0 fail；旧 ACP smoke 5/5；新 attach smoke 17 pass、0 fail、1 skip。唯一 skip 是 Windows 文件 symlink 权限不足；无需该权限的 `PID.json` junction 拒绝用例已经通过，另有真实 Windows named pipe fake-server 用例。新两文件语法检查通过，规格与代码质量审查未留阻断。

原生只读运行成功：`2026-12-17T16:11:57.710Z` 至 `2026-12-17T16:11:57.740Z`，目标为先前探针 `codebuddy-3dfb6795-4500-4607-9db4-e4f5d846dd60/workspace`。输出为 `outcome: attached`、`workspaceVerified: true`、`nativeProcessesStarted: 0`、`modelCalled: false`、`existingSessionsRead: false`。证据位于 `C:/Users/odison/AppData/Local/Sesswire/native-probe/codebuddy-attach-6787dd39-a987-49ca-b21a-a7abaa76b0b5/evidence.json`。这证明当前真实 IDE 已发布该工作区端点，且直接 IPC 能只附着并核对目录；不证明原生发送身份、模型入站或双向消息。先前 ACP 超时记录没有改写。

独立 CLI 备选路径也已收敛：真实 launcher 拒绝 `--settings` 和 `--strict-mcp-config`，不能照独立 Harness 文档传参。print 模式的 stdin 在启动 CLI 前先同步读到 EOF，不能把 `--input-format stream-json` 当作长期实时消息入口。若后续单独验证 CLI namespace，可以用一次性工作区的传统 hook 与 `--mcp-config` 观察根会话身份，再显式 `--resume <完整原生ID>` 验证空闲恢复；这仍不是活跃会话推送方案，也不能替代 IDE conversation/runtime 的可信映射。

当前交接点：无新增测试产品进程或模型任务；探针连接均已关闭。下一步先取得 IDE conversation/runtime 的可信映射和工具加载证据，再做一次性原生 send/reply。Codex↔Claude 的正式路由器双向往返、busy/resume/offline 和 SQLite 单 router 独占保护仍按主计划保持未验收。

## 新建终端会话的身份契约

后续只读核查找到了一个范围更窄、可以验证的入口：当前安装版本的 `conversation/create` 在参数为 `{}`、没有 prompt 时，会创建全新的终端 draft。它先创建 Harness session，再将该 runtime ID 同时写入 conversation 的 `originalId` 与 `runtimeSessionId`；若返回的 catalog ID 与 Harness ID 不相同，显式删除刚创建的 session 并抛错。此结论来自创建过程的强制校验，不是根据 UUID 外观或工作区猜测。

扩展 `index.js` 的 0 基字符偏移可复核如下：`createTerminalConversationHost` 的分支约 11774297，`createTerminalDraftConversation` 约 11821844，controller 的 `prepareConversation` 约 7967336，service 的 `prepareConversation` 约 12037820，`createConversationBoundToAgentSession` 约 8035758，manager 的 `createSession` 约 10206149，Harness connection 的 `createSession` 约 5580606。`ConversationManager.createConversation` 约 11268733 将 `originalId` 用作 catalog ID，并在同一次 catalog create 中持久化 runtime metadata。

传统 Hook 的 ID 也有可复核来源：`cli/dist-server/5737.cjs` 约 252440 的 `resolveHookSessionId` 返回 `session.meta?.parentSessionId ?? session.id`；`3558.cjs` 约 4264188 的 `executePostToolUseHooks` 逐次传入 `session_id`、`tool_use_id` 与本次工具输入输出。普通内置工具执行约 4316283 调用该方法，MCP 执行约 1796175 也经过此路径。因此可以对**本次通过该路径创建的根会话**实测 Hook ID 与 conversation ID 是否一致。子 agent、历史导入会话和其它创建路径仍不能继承此保证。

下一步只在已核验的一次性工作区发送一次无 prompt 的 `conversation/create {}`，保存新建结果；不列举或选择已有会话。只有随后在同一个新建会话观察到真实工具 Hook 的 `session_id` 与返回 ID 一致，并验证 Hook 结果返回模型，才能启用此路径的出站身份。创建请求写出后若丢失响应，记录 unknown，不自动再建。此阶段不改变 router 核心，也不将创建成功记为模型入站或 Sesswire 双向通信。

新增 `codebuddy-session.mjs` 与独立 smoke 后，规格审查通过；质量审查发现初始化超时测试的 20 ms 同时限制文件发现，导致一次 discovery-timeout。该测试改为等待实际 initialize 写出后推进模拟时钟，随后根代理与审查者分别运行均为 14/14。两份新文件语法检查通过。运行时输出不无条件声称身份相等，`nativeHookIdentityVerified` 保持 false。

真实无 prompt 创建已通过：`2026-12-17T23:49:51.541Z` 至 `23:49:51.996Z`，仍使用此前的一次性 `codebuddy-3dfb6795-4500-4607-9db4-e4f5d846dd60/workspace`。返回新 conversation ID `cfd8859b-ae1d-480e-b827-40dcd2810e65`，`outcome: created`、`workspaceVerified: true`、`creationAttempted: true`。证据为 `C:/Users/odison/AppData/Local/Sesswire/native-probe/codebuddy-session-269d10ba-61fe-43b0-9e8d-00651553232f/evidence.json`。本次只发送 initialize 与 create，未发送 prompt、未附着或列举会话。`nativeProcessesStarted: 0` 只表示探针没有启动产品；IDE 内部可能确保 Harness/MCP 运行，也没有监控已有 Hook/mod 的副作用。前两次证据包装命令在 JavaScript 解析阶段失败，未执行任何探针请求；修正 stdin module/换行传参后才执行上述单次原生创建。

## 2026-12-18 一次性根会话 Hook 身份实验

已实现 `codebuddy-hook.mjs` 与 `codebuddy-identity.mjs`，并通过一次新建根会话范围内的原生实验。本地/fake transport 验证与该原生结果分别记录。上节 `2026-12-17T23:49:51.541Z` 的成功仍仅为 create-only；identity orchestrator 自行创建另一个全新根 ID，不接收或复用 `cfd8859b-ae1d-480e-b827-40dcd2810e65` 作为目标，也不列举或选择已有会话。

Hook recorder 对 stdin 设 64 KiB 上限，manifest 与 observation 各 4 KiB；只匹配 `PostToolUse`、原生工具名 `Read`、manifest 中的新根 `sessionId` 与 marker 的精确 canonical 文件路径。它仅持久化 `{sessionId, toolUseId}`，以独占创建拒绝不同调用覆盖；文件写完、关闭并核对后才输出包含唯一 ACK 的 `updatedToolOutput`。同一 pair 的重复调用复用结果，不匹配事件无替换输出，冲突或无效输入只给固定错误码。ACK 不出现在 prompt 或 marker 内容中。

Orchestrator 只接受已标记的一次性工作区，拒绝已有 `.codebuddy/settings.json` 或 `settings.local.json`；它先准备工作区传统 Hook，调用无 prompt 的 fresh root 创建，再在再次核对工作区的连接上只附着该新 ID。随后只以原生 `intent: queue` 发送一次固定 prompt，要求 Read 唯一 marker 并原样报告工具结果。通过条件同时包含精确 conversation/subscription 下的原生 Read `toolUseId`、同新根 ID 且 `toolUseId` 相同的 Hook 记录、assistant 文本中的唯一 ACK，以及实际观察到 running→idle。Hook observation 改为在 turn settled 后读取，因为 recorder 会先打开文件再写入，过早读取可能遇到部分写入。

实验保留原生 queue 调度，不自动重试、不取消，不变更 provider、凭证或全局配置。只在 prompt 尚未尝试或 turn 已 settled，且工作区 settings 仍与本次生成内容完全一致时删除该文件；unknown 且未 settled 时保留 settings 并记录清理结果，不把断开连接当作 turn 已结束。证据和 marker 保留供核查。

本地 Hook smoke 为 13 pass、1 skip（Windows 文件 symlink 权限）；identity observation smoke 10 pass；identity fake transport smoke 6 pass；核心测试 49 pass。独立审查者批准部分写入修正，并复跑 identity 10/10、transport 6/6。它们验证 recorder、精确通知筛选、assistant ACK/原生 Read 关联和有界传输失败，本地结果本身不证明真实 Hook 加载或模型观察。

真实单次 identity 运行已通过：`2026-12-18T01:14:08.043Z` 至 `01:14:29.723Z`，新 conversation/root ID 为 `d86660e5-08e6-4696-a9f8-d5ba2e8357ad`，与上节 create-only ID 不同。输出 `outcome: verified`、`nativeHookIdentityVerified: true`、`assistantAckObserved: true`、`nativeReceipt: accepted`、`turnSettled: true`、`workspaceSettingsRemoved: true`；`existingSessionsRead: false`、`productLaunchInvoked: false`。Hook 证据为 `{sessionId: d86660e5-08e6-4696-a9f8-d5ba2e8357ad, toolUseId: call_91a7f44eaac64516b207cda1}`，与该新根的原生 Read 调用匹配。证据为 `C:/Users/odison/AppData/Local/Sesswire/native-probe/codebuddy-identity-3107cbbc-1e71-40a5-aa49-2c0babdf7450/evidence.json`，同目录保留 `hook-observation.json`。这证明本次新建根的传统 Hook 逐调用 ID 关联和替换输出被 assistant 观察，尚不覆盖历史会话、子 agent、其它创建路径或正式通信工具。

## 2026-12-18 静态 MCP 准备设计与原生批准门槛

新根 Read Hook 身份验证没有证明 MCP 通信工具能在该工作区加载。后续采用独立的 preparation-only 静态 MCP 探针，将配置准备和真实工具调用分开验收。`codebuddy-mcp-ping.mjs`、`codebuddy-mcp-prepare.mjs` 及各自的 `-smoke.mjs` 已实现；规格审查、输出失败修复后的根代理验证、最终独立 transport 复审、真实配置准备与用户原生批准已完成，连接和 tools/list 有日志与 readiness 证据。该准备检查点尚无逐调用 MCP 身份；后续静态调用及独立 MCP Hook 身份实验分别记录于下文。

当前安装版本 `extensions/genie/out/extension/index.js` 的 0 基字符偏移给出明确门槛：`getWorkspaceSettings` 约 6308126 读取项目 MCP 文件；`mergeMcpSettings` 约 6433875 强制将项目项标记为 `configSource: project` 并加入 `projectPath`。stdio schema 约 6349346 要求字符串 `command`，支持 `type: stdio`、字符串数组 `args`，`cwd/env` 可选。`getState` 约 6340312 先检查 `workspaceTrusted`，再按项目路径、server 名称与配置 fingerprint 查询批准状态；`resolveProjectMcpApprovalState` 约 6432226 将可信工作区中的未知项目配置判为 pending。fingerprint 计算约 6430614 涵盖 type、command、args、cwd、env、url、headers 和 roots，不能把批准旧配置当作批准新配置。`approve` 约 6341080 的 `once` 模式只加入内存 `sessionAllowed`，其它批准模式会持久化。本次只读复核了这些源码，未读取或修改用户审批存储。

实现使用唯一字母数字 server 名称，在精确的一次性工作区生成 `.mcp.json`。`codebuddy-mcp-ping.mjs` 仅依赖 Node 内置模块，ping 原样返回本次原始 run marker；`codebuddy-mcp-prepare.mjs` 的 CLI 为 `--prepare <workspace>`、`--status <runRoot>`、`--cleanup <runRoot>`，以有界输入和固定错误码失败，拒绝既有配置、路径重定向与无效运行记录，独占创建生成文件，只清理仍与本次生成内容完全相同的 `.mcp.json` 并保留证据。不创建 Hook 或会话，不调用模型，不设置 env 或 autoApprove，不修改全局/provider 配置，不发网络请求。prepare 的 `serverStartInvoked: false` 仅描述探针没有调用 server 启动器，IDE 的文件 watcher 可能自行尝试加载；不能据此断言 server 未启动。

status 的 `readinessVerified` 只依据 ready 证据，`readinessMeaning` 固定为 `server-initialize-and-tools-list-requests-seen-only`：它只说明 server 曾在同一连接上看到 initialize 与 tools/list 请求，不证明相应响应送达、当前存活、原生会话身份或模型工具可见。静态 ping 暂无逐调用原生身份，不把 stdio 进程/PID 或该 ready 文件当作身份凭证。

初轮根代理与规格审查者分别运行新探针的 23 tests，均为 21 pass、0 fail、2 skip（Windows 文件 symlink 权限），规格审查通过。质量审查随后 REQUEST CHANGES，发现 P2：输出失败后，stdin 仍打开或 write callback 被挂住时，server 可能无法有界结束。该问题已修复，输出失败会中止等待并停止输入；根代理检查修正后的实际代码（`codebuddy-mcp-ping.mjs` 第 153–227 行）后重新运行组合 26 tests，结果 24 pass、0 fail、2 skip（同一 Windows 文件 symlink 权限限制），核心 49/49，四份 Node 语法检查与 `git diff --check` 均退出 0。初轮与新增测试覆盖有界协议/文件读取、无效或既有配置拒绝、独占创建、精确未变清理及输出失败回归。最终独立 transport 复审 PASS，单独 ping smoke 14 tests、13 pass、1 expected Windows symlink skip、0 fail；本地结果仍与后续原生证据分开记录。

项目文件刷新本身有 watcher：约 12102339 监听 `.mcp.json` 创建/变更，约 12089385 使用 500 ms debounce，约 12103644 刷新配置；未找到已证实的 60 秒 MCP 缓存门槛，不能用固定等待替代批准证据。此前将扩展 webview 的 Settings > MCP 路径用于普通 IDE 设置是不准确的，更新后的入口与实际批准结果见下节；当前公开 conversation bridge 没有 MCP 批准方法。原生启动必须在 workspace trusted 且该项目 server fingerprint 获批后验收。

真实 prepare 已于 `2026-12-18T03:00:40.813Z` 执行，工作区仍为先前一次性 `codebuddy-3dfb6795-4500-4607-9db4-e4f5d846dd60/workspace`。运行目录为 `C:/Users/odison/AppData/Local/Sesswire/native-probe/codebuddy-mcp-c3ad11b6-7736-415a-ba5b-aa3563279c41`，其中 `preparation.json` 记录唯一 server `sesswireprobe328c9349637f`、预期工具 `mcp__sesswireprobe328c9349637f__ping` 与精确生成配置。后续 status 为 configuration unchanged、readiness false；本次没有 prompt 或模型调用。精确目标 window2 的产品日志第 12526 行显示该 server 被 project approval gate 阻止（state=pending），connection not started；第 12530 行显示 pending approval 正在通知用户。这是实际批准门槛证据，不是 MCP 启动或工具调用成功。

真实准备后，根代理重新调用 Computer Use `list_windows`，仍因 native pipe 的 os error 2 失败，当时异步请求测试者在准确一次性工作区完成原生批准。该历史等待现已结束，后续实际批准与 readiness 结果见下节。没有绕过该门槛或直接改写审批存储。

## 尚未完成的原生验收

### 更新重启后的 UI 路径修正（2026-12-18）

用户反馈 IDE 设置侧栏只有账户、Agent、编辑器、浏览器与帮助等分组，未见 MCP；此前扩展 webview 的设置标签不能作为 IDE 原生设置页的已呈现证据。用户明确要求重新打开测试工作区后，根代理通过既有 `buddycn.cmd --new-window <原测试workspace>` 启动，随后只读 discovery 确认精确工作区 endpoint 存在。新日志 `logs/20261218T112345/window2/exthost/Tencent-Cloud.coding-copilot/腾讯云代码助手.log` 第 659/666/708 行确认同一 `sesswireprobe328c9349637f` 重新进入项目审批 pending、通知用户、连接未启动；配置未重建或更名。

安装源码另有命令 `tencentcloud.codingcopilot.mcpMarket`（中文 `MCP 市场`），其 handler 直接通过扩展 ChatViewService 打开 `/settings`，state 为 `{tabKey: mcp, mcpTabKey: 2}`；普通 `CodeBuddy 设置` 则在 chatRunsInIde 时转发到原生 IDE 页面。可操作路径修正为：在精确测试项目按 `Ctrl+Shift+P` → `MCP 市场` → `我的 MCP`，匹配本次 `.mcp.json` 的 server；如提示信任工作区，先按原生流程完成。实验建议“仅本次允许”，它可能在重启后失效；配置 fingerprint 改变需要重新批准。不要把本次随机探针名称作为固定安装配置，也不要编辑审批存储来绕过批准。用户反馈已实际点击允许，但没有截图；不能宣称每个渲染控件均已由代理肉眼核验。

此后用户实际选择为“始终信任此项目”，日志确认 `mode=always`，已持久批准，不能记录为 once。精确日志 `logs/20261218T112345/window2/exthost/Tencent-Cloud.coding-copilot/腾讯云代码助手.log` 第 2008/2009 行时间文本为 `2026-12-18 12:09:37.495`/`.731`；第 2040 行 `12:09:40.210` 为 connect complete，第 2044 行 `12:09:40.226` 为 fetched 1 tools、0 prompts、0 resources。第 2042/2043 行的 prompts/resources `-32601` 来自最小探针未实现这两项能力，不妨碍此次 tools list，不能记为产品故障。这些时间按日志原文记录，不推断时区。`ready.json` LastWrite 为 `12:09:40`。

在批准后的初次检查点，根代理对同一 runRoot 重新执行 `--status`，结果 configuration unchanged、`readinessVerified: true`；ready 内容为 `{initialized: true, toolsListed: true}`。这只记录同一连接曾看到 initialize/tools/list，与连接完成和一个工具的日志相符；该检查点尚未执行原生 ping，也不证明当前进程存活。随后调用的证据独立记录如下。

### 2026-12-18 静态 MCP 原生调用观察

经独立审查的一次性 `invoke-once.mjs` 使用原批准配置，通过 status 核验 unchanged/readiness true，以独占证据文件防重复运行；仅创建并附着本次全新根会话，再提交一次 prompt。首次启动因 Windows ESM import 缺少 file URL 在模块加载阶段退出，没有创建会话或发送 prompt；修正导入后，唯一原生调用在 `2026-12-18T04:30:15.101Z`–`04:30:31.862Z` 执行。新根为 `1137f74e-79cc-4fc5-a95a-bdf91dfeb41b`，证据保存于前述 runRoot 的 `invocation-evidence.json`。没有读取用户旧会话、变更项目 MCP 配置或发送第二次 prompt。

本次原生受理为 accepted；精确工具 `mcp__sesswireprobe328c9349637f__ping` 通过 `mcp_call_tool` 投影被观察到，参数精确匹配本次输入 marker，tool ID 为 `call_d28347812c714078900f422d`。assistant 文本包含独立的原始输出 marker；该输出不在 prompt 中。观察到 running→idle。`nativeSessionIdentityVerified` 保持 false：这次静态工具调用不能证明逐调用 MCP Hook 身份。

原始 `outcome` 为 `unverified`，因为预先规定不允许任何额外工具，却观察到另一个 tool ID。随后仅对本次自建、已空闲的会话做只读 attach，过滤保存工具名称、ID 与必要参数，证据为 `invocation-inspection.json` 和 `invocation-inspection-tool-names.json`。确认仅有 `ToolSearch`（`call_cdfb84466e9e4efcb536a098`，`tool_names` 仅含本次精确 ping 全名）和上述 ping。因此已经观察到工具发现、精确调用、返回值读取；严格的单工具实验条件未全部满足，保留原始结果，不事后改判 PASS，也不自动重跑。快照中未暴露 `tool.result`；检查文件由字段缺失计算出的 `resultSuccess: false` 不能当作工具失败证据。下次独立实验应预先允许仅发现目标 ping 的精确 ToolSearch 步骤，并继续拒绝其它工具。

该静态实验结束时，逐调用 MCP Hook 身份尚 pending；下节记录另一轮独立实验。CodeBuddy 尚未拥有正式 Sesswire 双向适配器，不能把静态调用或产品 ID 登记标记为完整接入。

### 2026-12-18 MCP Hook 逐调用身份实验

本轮复用同一已批准 MCP 配置，没有重新 prepare、更名或修改 .mcp.json。先扩展现有 `codebuddy-hook.mjs`，增加 version 2 manifest：精确键为 `version/sessionId/toolName/marker/rawOutput/observationFile/ack`。它只匹配 PostToolUse、manifest 中的新根 session ID、完整 qualified ping 工具名、精确单键 marker 参数，以及原生 `tool_response` 内容数组 `[{type: 'text', text: rawOutput}]`；不接受字符串或 content 包装对象。会话界面投影为 mcp_call_tool，与 Hook 的 qualified tool_name 分别验证，不相互替代。记录仍仅有 `{sessionId, toolUseId}`，独占写入并关闭后返回独立 updatedToolOutput ACK；不匹配、冲突或非法输入无 ACK。

已安装 Harness 的 `cli/dist-server/3558.cjs` 0 基字符偏移约 1796175 将完整工具名、原始参数与 content 数组交给 executePostToolUseHooks；约 4264182 构造 session_id、tool_name、tool_input、tool_response、tool_use_id。MCP 路径约 1796322 将 updatedToolOutput 替换为文本 content 后返回模型。原生 ID 仍遵循前述 resolveHookSessionId 规则；本轮只使用已证实 ID 相等的新建根创建路径，不扩展到任意历史会话或子 agent。

新增 `codebuddy-mcp-hook-smoke.mjs` 先运行 RED：现有 recorder 拒绝 version 2，6 项中 5 fail、1 pass；扩展后与旧 Read Hook smoke 一起运行，20 tests、19 pass、0 fail、1 skip（Windows 文件 symlink 权限）。覆盖精确 identity/参数/原始内容、误用 mcp_call_tool 作为 Hook 名称、其它会话、输入输出包装错误、重复/冲突、manifest 和输入边界及真实 CLI。核心 npm test 为 49 pass、0 fail；语法检查通过。委派的最终审查因任务正文在代理上下文中不可用而未完成，不能将其描述为独立审批通过；根代理直接检查脚本与本地结果后执行了下述实验。

一次性 `identity-once.mjs` 位于原 MCP runRoot，执行前以 wx 独占创建 `identity-evidence.json` 防重复；只创建并附着本次新根，核验精确 workspace 和仅 system 的初始快照，再以原生 intent queue 提交一次 prompt。预先判据允许零或一次只发现目标 ping 的精确 ToolSearch，要求恰好一次 ping、零其它工具、原生/Hook ID pair 一致、独立 Hook ACK 出现在 assistant 文本，以及观察到 running→idle。ACK 不在 prompt 或 server 原始输出中，未采用自动重试或取消。

真实运行于 `2026-12-18T05:40:58.342Z`–`05:41:12.787Z`，新 conversation/root ID 为 `bb052a6e-b4ba-4ede-a3e4-9f8a15524f4c`，ping 原生和 Hook 的 tool-use ID 同为 `call_00_O6vkDzDegT6oH0I6U2mY0409`。结果为 outcome verified、nativeSessionIdentityVerified true、nativeReceipt accepted、assistantHookAckObserved true、sawRunning true、turnSettled true、workspaceSettingsRemoved true；一次精确 ToolSearch、一次 mcp_call_tool ping、unexpectedToolCallCount 0。既有会话未读取，未调用产品启动器。证据位于 `codebuddy-mcp-c3ad11b6-7736-415a-ba5b-aa3563279c41/identity-evidence.json` 与 `identity-hook-observation.json`。临时 settings 仅在仍与生成内容相同且 turn settled 后删除，原 MCP 配置与批准继续保留。上次静态调用的 unverified 记录保持不变。

该结果证明本次新根的 MCP PostToolUse Hook 具有可关联的原生身份，且替换结果被模型观察到。它没有给静态 MCP server 增加可信 native ID：共享 server 不得根据 PID/env 或模型参数归属发送人。后续适配器应让拥有原生身份的 Hook 边界执行路由，或另行实测关联机制；当前只做接口证据，不提前在无身份的 MCP tools/call 中产生发送副作用。正式通信工具加载、精确入站、短码发送与显式回复闭环、历史会话、子 agent、退出/重连仍 pending。
