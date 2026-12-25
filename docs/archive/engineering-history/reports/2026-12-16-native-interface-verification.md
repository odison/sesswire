# Windows 原生接口验证记录

- 日期：2026-12-16 至 2026-12-17；历史执行记录中的本地时间为 Asia/Shanghai，UTC+08:00；JSONL 中的 `Z` 表示 UTC。
- 当前状态（2026-12-17 证据核对）：本地协议探针通过；沿用已有 provider 已证明 Codex A/B 真实逐调用身份、一次 A 空闲 queue 受理及终端/模型观察。CC polling 已证明真实身份、新鲜空闲会话入站、两个同时在线原生进程在同 cwd/独立探针端口下各目标的一次定向投递，以及同一 A 进程 /clear 后原生 UUID 变化和首次新身份投递/模型观察。
- 当前边界：Codex 同目录双会话定向投递已补充于第 9 节；有效忙时实验、离线 queue/resume，以及 CC 忙时、resume/reconnect 仍未完成。两产品的双进程结果只覆盖各次有界拓扑，不扩展为跨 namespace、错误配置或多运行时同 ID 的隔离证明。首次终端可见时间未捕获；CC A、B、A /clear 后的 ingress→observe 分别为 36.518 / 37.977 / 48.853 秒，不计 30 秒内观察通过或完整任务完成。CC Channel 仍 unavailable，部分 identity 后中转站 502 单独保留。官方账号登录不是当前 provider 路径的前置条件。最小路由核心现已实现并进行本地验证；真实跨产品往返仍未验收。
- 代码：`probe/native-interfaces`；基础探针提交 `f6bb9c2`。
- 范围：第 1–4 节记录 12 月 16 日的本地检查；第 7–8 节补记沿用当前 provider 的原生交互与独立 polling 结果。

## 1. 环境与隔离

| 项目 | 本机观察 |
| --- | --- |
| Codex CLI | 0.177.4 |
| Claude Code | 2.1.335 |
| Node.js / npm | v24.0.2 / 11.3.0 |
| PowerShell | 7.6.11 |
| MCP SDK | @modelcontextprotocol/sdk 1.32.2，精确固定并保存 lockfile |

2026-12-16 的历史检查使用一次性目录，不读取或复制现有凭证、历史会话或 transcript，不向当前工作会话发送测试消息。测试命令在各自子进程中设置 `CODEX_HOME` 或 `CLAUDE_CONFIG_DIR`；独立认证检查清除了五个显式认证环境变量，只保存登录布尔状态与退出码。后续 current 模式的执行意图见第 6 节。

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

## 4. 历史隔离认证检查与未验证项

2026-12-16 22:09:29，本轮 LOCALAPPDATA 准备目录中的认证状态检查：

| 产品 | 命令 | 结果 |
| --- | --- | --- |
| Codex | `codex login status`，临时 CODEX_HOME | 退出 1，Not logged in |
| Claude Code | `claude auth status --json`，临时 CLAUDE_CONFIG_DIR | 退出 1，loggedIn=false |

仅过滤后的检查结果写到准备目录的 `auth-preflight.json`；未保存认证响应、账号信息或 token。

以下为 12 月 16 日历史缺口；12 月 17 日的部分新证据见第 7–8 节，其余不能从本地自检推导通过：

| 原生场景 | 截至 2026-12-16 的证据缺口（历史） |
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

继续按[探针说明](../../../../tools/probes/native/README.md)使用现有中转站/provider 和 `-ProfileMode current`。该模式保留继承的 profile、认证和 provider 环境；不要设置空 profile 或清理认证变量。第 7–8 节已有真实 identity、Codex A 入站、CC polling 有界双进程定向投递和 /clear 后新身份入站证据，后续使用本轮准备的 workspace、一次性 MCP 参数和独立 A/B 证据路径补齐有效忙时实验、Codex 双会话投递隔离、离线恢复及 CC resume/reconnect；每个新增或恢复的测试会话仍需记录当次原生身份，不能借用旧会话身份。官方登录状态仅作诊断；目录信任及 Channel 确认仍需保留原生交互步骤。主动选择隔离认证时仍可使用 `isolated` 模式。

身份、原生入站及同目录双会话条件成立之后，再写最小单播往返实现计划。当前不选定正式路由核心的框架，不把实验启动辅助脚本当成用户必须使用的入口。

## 6. 2026-12-17 执行意图修正

2026-12-17 10:34:30 +08:00 对准备目录的隔离 profile 重新做了过滤后的认证状态检查：Codex 官方登录状态为 false，Claude Code `loggedIn` 为 false。该结果只描述隔离 profile，不能判断用户已有 provider 是否可用。随后用户澄清使用中转站配置；Codex 与 Claude Code 的官方登录流程均已取消，未完成登录。这里保留 2026-12-16 的历史检查事实，同时撤回将官方登录视为后续所有原生验证统一前提的判断。

当时的下一步是继承现有 provider 配置，运行新的原生测试会话并取得模型与逐调用 identity 证据。10:34:30 +08:00 的这次执行意图修正尚未启动或完成这些原生实验，当时第 4 节仍全部为 **unproven**；这不是当前验证状态，后续原生观察见第 7 节。不读取、复制或打印现有凭证，不读取历史 transcript。

[Claude Code Channels 官方说明](https://code.claude.com/docs/en/channels)要求通过 claude.ai 或 Console API key 使用 Anthropic 认证，并明确不适用于 Amazon Bedrock、Google Cloud Agent Platform 和 Microsoft Foundry。该说明不能证明任意中转站兼容 Channel；实际模型可用性、identity mod 和 Channel 加载/收信需要分别记录证据。若 Channel 在现有 provider 下被拒绝，应保存具体非敏感状态，不能从继承环境或模型调用成功推导其通过。

## 7. 2026-12-17 当前中转站配置的原生观察

使用现有 provider/profile，未打印、复制凭证，未更改模型供应商。在准备目录 workspace 中另开原生交互会话；没有向当前工作线程发送消息。Codex 仍为 0.177.4，CC 为 2.1.335；跳过 Codex 升级提示。日志根目录仍为第 1 节 ProbeRoot。

| 场景 | 实际证据 | 结论边界 |
| --- | --- | --- |
| Codex 当前 provider | 原生交互模型能响应；初次 -a never 报 MCP tool call requires approval, but approval policy is never | 认证不是阻塞。启动器改为 read-only + on-request，使用原生工具确认 |
| Codex A 真实身份 | codex-a.jsonl，2026-12-17T03:20:44.938Z，conflict=false；threadId=01a281fe-2dc6-7da2-99aa-c9ac2b1a144b | proven：一次真实逐调用身份 |
| Codex B 真实身份 | 同 workspace 同时运行的另一原生进程；codex-b.jsonl，03:36:14.226Z，conflict=false；threadId=01a28209-dc2b-72d1-a832-ca7e739f0e7d | proven：同目录来源可区分；未完成 A/B 各自定向入站 |
| Codex 空闲单次 queue | 11:26:56.203 至 11:26:56.739 +08:00，仅对本次 A UUID 调用一次 queue，不带 resume；退出 0；client message ID=01a28209-e6b1-7ad1-a381-509a0de915b5 | proven：本次原生队列受理；记录在 native-experiments.jsonl |
| Codex A 收信 | A 原生终端显示 sesswire-idle-cf7d29b31c344c3489f84f19a1a1f1ee；模型原样回复该 marker | proven：一次指定会话入站和模型观察。未捕获精确首次显示时间，未完成 30 秒计时标准；不报告延迟或双会话投递隔离通过 |
| Codex 忙碌实验 | 请求六次 5000 ms wait；审批和取消干扰了序列；codex-a.jsonl 在 2026-12-17T03:43:42.621Z 记录至少一次 wait 实际执行，未完成六次序列；没有投递 busy marker | invalid/incomplete：不能推导忙时行为。另观察到继承配置的 hook 失败、B 模型并发限制提示，未修改用户配置绕过 |
| CC mod 与身份 | A 原生交互实际执行 sesswire-probe - identity (MCP)，返回 sessionId=38ae224d-b5ab-46b6-b5df-3dfdcb630871 | proven：mod 实际加载和一次真实身份；尚未验证 clear/resume/reconnect 或 B |
| CC Channel | 启动显示 --dangerously-load-development-channels ignored (server:sesswire-probe-channel)，Channels are not currently available | 当前入口 unavailable；未发 HTTP marker。提示不能确定具体账号、provider、开关或组织策略原因 |
| CC 后续模型请求 | identity 返回后，中转站报 502 previous_response_id requires an OpenAI … 并重试；本轮中止该测试重试 | 模型传输故障单独记录；未改中转站配置。未证明 CC 消息入站观察 |

证据更正：`native-experiments.jsonl` 中 2026-12-17T11:43:42.3428528+08:00 的 `manual-native-observation` 曾将 `busyExperiment` 写为 `invalid-cancelled-before-wait`。该判断早于 `codex-a.jsonl` 的 03:43:42.621Z wait 记录，不能再解释为“没有 wait 执行”。保留原行，并追加 `manual-native-observation-correction` 明确至少一次 wait 已执行；由于六次序列未完成且未投递 busy marker，忙时实验仍为 invalid/incomplete。

运行时生成的 cc-mod/.claude-plugin/types/claude-code/index.d.ts 确认本机有 $.env.get、$.clock.every、$.http.fetch、$.prompt.submit。submit 默认等待空闲，返回进入的 text 或 drop。官方参考：https://code.claude.com/docs/en/plugins/mods/api.md 。本节检查点的下一候选是独立 polling mod 探针，不使用 wait:false、asUser、turn.abort 或任务优先级；后续执行见第 8 节。声明存在不等于原生入站通过。运行时生成的 types 与仅 extends 生成配置的 tsconfig 保持本地忽略。

本节检查点尚未运行 polling；后续本地检查、审查和一次原生入站的结果单列在第 8 节，不能用它改写此处 Channel unavailable 或中转站 502 的历史事实。

## 8. 2026-12-17 独立 polling mod 原生入站

继续使用现有 relay/provider、同一 ProbeRoot 和 workspace，独立启动 `cc-poll.mjs` 与加载 `cc-poll-mod` 的原生 Claude Code 交互会话，不加载 Channel。本路径使用实际 `$.session.id()` 轮询注册目标，后台仅调用默认参数的 `$.prompt.submit({ text })`；没有使用 `asUser`、`wait:false`、任务优先级或 turn 中断，也未更改 relay 配置。它是原生入站的一种已实测变体，不代表所有 provider 或会话状态均可用。

根代理分别执行过两轮 Node 语法检查与 `cc-poll-smoke.mjs`，均通过；末次 smoke 证据为 `C:/Users/odison/AppData/Local/Temp/sesswire-poll-smoke-WxuXjg`。`claude plugin validate --json` 结果为 `success=true`、退出 0；规格审查和质量审查均批准。fake-host smoke、静态校验及审查只验证本地边界，下面的原生证据单独成立。

| 原生检查点 | 实际证据 | 结论边界 |
| --- | --- | --- |
| 首次 polling 启动 | cc-poll-a.jsonl 在 05:07:50.164Z 注册 `daac687c-1d66-4141-be5f-47037867ea59`；原生界面警告 observe 的 `isReadOnly=false` 必须为 true 或省略 | 修正为 observe 省略该 trait，identity 保持 true；首次注册不能当作工具或原生入站通过 |
| 修正后 identity | 05:11:21.594Z 注册 `bdbfb972-4f8a-468a-8a0d-da23a0d8e896`；原生 identity 工具实际返回该 UUID 与 `pollActive=true` | proven：此新 mod 的实际身份和轮询启用；工具之后模型请求报 relay 502 `previous_response_id requires an OpenAI …`，重试由 Esc 取消，单独记传输故障 |
| Stop 后单次入站尝试 | marker=`sesswire-poll-idle-5e4cc77927d74340ac6bde4157fcb806`；HTTP 202；05:18:17.356Z ingress、.835Z handoff、.864Z `native-submit-result/dropped`，均为上述 bdbf UUID | dropped：未证明模型观察；发生在 Stop 之后，具体 drop 原因未证实，没有重投该 marker |
| 新鲜空闲会话目标 | 新会话在任何用户 turn 前于 05:21:44.981Z 从实际 `$.session.id()` 注册 `a4e4d03f-dc0b-4a97-9969-e99e0928b160` | 本次目标取自该端口日志的本次原生注册，避免先调用 identity 后 relay 502/Stop 干扰入站；不从名称、目录或历史会话推断 |
| 单次原生入站 | marker=`sesswire-poll-fresh-0487c2b5d5024dfb882e7f3d480f0858`；05:23:10.589Z `http-ingress`、.717Z `poll-handoff/unknown`、05:23:11.091Z `native-submit-result/accepted` | proven：一次原生 API 受理；HTTP 202 自身仍只有 pending/unknown，不能代替 accepted 或 observe |
| 终端与模型观察 | 05:23:47.107Z `model-observation-tool` 记录相同 marker 与 a4e4 UUID；根代理直接看到终端插件来源、marker、真实 observe 调用及同一 UUID | proven：当前 relay 下，一次新鲜空闲会话的真实入站和明确模型观察；不是完整业务任务完成证明 |
| B 在 A 在线时定向入站 | 同 cwd、A 原生进程仍在线；B 于 05:26:17.800Z 注册 `1983d000-5775-4696-9aed-c9fd1a93bb5f`。单次 marker=`sesswire-poll-b-23c27cd6a34e47e9ba3e5c3063630f23` 在 cc-poll-b.jsonl 记录 05:28:02.833Z ingress、.992Z handoff、05:28:03.403Z accepted、05:28:40.810Z observe，均为 B UUID；根代理直接看到 B 终端插件来源、marker 与真实 observe | proven：B 的指定会话入站及模型观察；截至 05:29:09Z 检查 A 日志未见此 B marker。此检查点的初次 A 入站早于 B 启动，反向同时在线结果见下行 |
| 同进程 /clear 与新身份入站 | 原 A 原生进程约 05:29:37Z 执行 /clear，05:29:37.993Z 实际轮询 UUID 从 `a4e4d03f-dc0b-4a97-9969-e99e0928b160` 变为 `30937431-17af-4c72-9574-442876c08430`。B 仍在线；单次 marker=`sesswire-poll-clear-2c915c2dda0949f1b671e28f4fc86c5f` 于 05:31:18.963Z ingress、05:31:19.225Z handoff、.452Z accepted、05:32:07.816Z observe，均为新 UUID；根代理直接看到 A 终端插件来源、marker、真实 observe 及同一新 UUID | proven：本次 /clear 导致原生 ID 变化，首次新身份定向入站和模型观察成功；不推导 resume/reconnect 行为 |
| 有界双进程定向投递核对 | 根代理在 2026-12-17T05:32:38Z（13:32:38 +08:00）检查两日志：A 无 B marker，B 无 A /clear marker；B 投递时 A 在线，A /clear 后投递时 B 在线 | proven：本次两个原生进程、同 cwd、独立服务/端口和实际原生 UUID 下，各目标的一次指定会话投递；不覆盖更广 namespace、错误配置或多运行时相同 ID |
| 原生退出与显式服务关闭 | A/B 分别 /exit，原生产品退出码均为 0。两个独立 HTTP 服务另在各自终端 Ctrl+C，shell 退出码均为 1、无 stderr。13:35:56.0095277 +08:00 的 lifecycle 记录确认 PID 10824 / 21472 不存在、端口 10507 / 13537 无监听 | proven：本次产品正常退出及显式关闭服务后的资源清理；不声称原生退出自动关闭服务，也不声称 Ctrl+C 为退出 0 或真实原生测试证明自然 EOF。自然 EOF 退出 0 只有本地 smoke 证据 |

以上原生事件来自 ProbeRoot 下 `cc-poll-a.jsonl` / `cc-poll-b.jsonl`，时间为 2026-12-17 UTC；单次 HTTP 请求、非敏感回执、手工终端观察和显式服务关闭结果另见 `native-experiments.jsonl`。A / B / A /clear 后从 HTTP ingress 到 observe 的日志事件间隔分别为 36.518 / 37.977 / 48.853 秒，均超过 30 秒；精确首次终端可见时间未捕获，不把该间隔当作首次显示延迟或性能基准。30 秒内没有证据时的 unknown 不授权重发；继续观察记录的是各自同一个单次 marker 的后续 observe。此前只覆盖 A/B 单边投递的观察记录保留为历史检查点，本次最终观察另行追加。

原生实验收尾后，根代理再次运行三组 smoke，退出码均为 0：Codex 合成协议证据 `C:/Users/odison/AppData/Local/Temp/sesswire-codex-smoke-9HT7G2`；Channel transport 证据 `C:/Users/odison/AppData/Local/Temp/sesswire-channel-smoke-AEw5mB`；polling fake-host 证据 `C:/Users/odison/AppData/Local/Temp/sesswire-poll-smoke-wxtpeB`。PowerShell 7 与 Windows PowerShell 5 的脚本解析，以及最终新增 polling JavaScript 语法检查均通过。上述本地检查不扩大原生实验的结论。

这里的两个目标分别接收外部测试请求，尚未让 A 向 B 发消息或让 B 回复 A；不能称为会话互通闭环。待完成：CC polling resume/reconnect、有效忙时及离线恢复，更广拓扑和错误配置下的隔离；Codex A/B 定向投递隔离、有效忙时实验、离线 queue 与精确 resume；两产品未配置会话热接入；最终跨产品往返。30 秒内观察和精确首次可见时间没有通过证据。正式路由核心尚未实现。

## 9. 2026-12-17 Codex 双会话定向投递

在同一准备 workspace、沿用现有 provider/profile 的两个新 Codex CLI 原生交互进程 C/D 中，分别通过本次 MCP identity 工具取得 threadId；两次均 `conflict=false`。会话 UUID 分别为 `01a2828e-2bba-77b1-bd42-12fe88c2563b` 与 `01a2828e-2ba8-7913-8e0f-2b97e1592760`。每个 UUID 只运行一次 `codex queue --thread <本次 threadId> --message <唯一 marker>`，未使用 `--resume`、`--last` 或重试；两次命令退出码均为 0，原生返回各自的 queued message ID。

C 的 marker `sesswire-c-target-a52fc22de91148adaf09669085b5c7f6` 和 D 的 marker `sesswire-d-target-b2219c6480cf424499ce397038530a62` 均出现在各自终端；稍后的终端检查也分别看到了模型原样回显。两边捕获输出都没有出现对方 marker，因此本次有界同目录双进程测试支持按真实 thread UUID 定向投递。首次检查时两个模型仍在工作；后一次检查才观察到回显。检查间隔内没有连续采样，精确首次回显时间及 30 秒内是否观察到均未知。没有重新投递 marker。

两会话分别在 06:01:44–06:01:47 UTC 通过 `/exit` 正常退出，退出码均为 0。06:04:08.0169371 UTC 清理核对确认两个 Codex PID、两个 MCP Node PID 均已消失，没有残留匹配进程。未向用户现有工作会话发送消息，也未改 provider、profile、认证或全局配置。原生 identity 和队列记录见准备目录 `codex-c.jsonl`、`codex-d.jsonl`、`codex-targeting-cd.jsonl`。

本结果不证明忙时读取、离线恢复、resume、热接入或 Codex↔Claude Code 的消息往返；这些保持待验证。Codex 退出码 0 仍只表示原生队列接受，不等于模型已读或处理。
