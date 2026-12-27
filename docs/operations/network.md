# 两台 Windows 电脑配对与直连检查（试用）

本次试用可以让两个 Sesswire 节点互相确认身份、保存邻居、验证直连并同步明确共享的会话名片。**已在本机双节点回环环境验证直连收发，实体机验收和多跳中继尚未完成。** 仅做配对时无需启动 Agent。两台电脑分别[安装并启动 Sesswire](../getting-started/install.md)，在各自的 PowerShell 中进入已安装版本。若更改过本机控制台端口，先按[查询说明](../getting-started/install.md#console)设置 `SESSWIRE_URL`。

```powershell
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
```

示例：A 为 `192.168.1.2`，B 为 `192.168.1.3`。换成各自网卡的私有 IPv4 地址（`10.x.x.x`、`172.16.x.x` 至 `172.31.x.x` 或 `192.168.x.x`）。节点端口默认为 TCP `43130`，可选 `1024` 至 `65535`。`127.0.0.1` 仅供同一台电脑上的两个隔离实例测试，两端都要选回环地址并使用不同端口。

## 用网页配对

两台电脑分别运行：

```powershell
npm run network -- open
```

普通控制台仍只读。命令自动打开本机管理页，无需粘贴 token。网址 `#` 后的单次票据有效 60 秒；页面立即清除该片段，换取只在当前页面内存保留、有效 10 分钟的组网管理权限。刷新、关闭、退出管理或超时后，重新运行命令即可，已保存的设置继续生效。

1. **两端**在「本机节点」选择各自网卡，点「启用局域网」，确认都显示「正在监听」。
2. **B** 点「允许请求 2 分钟」，**A** 填写 B 的地址和端口，点「发送请求」。邀请只接收一次请求。收到请求后，另有 2 分钟供双方确认。
3. **两端**各自核对：「待配对」中的对方节点 ID 和完整公钥指纹（SHA-256，SPKI）必须与另一台电脑「本机节点」的两项值一致。任一不符就点「拒绝配对」。一致时，A 给 B 取名 `dev`，B 给 A 取名 `desk`，分别勾选核对框并点「确认配对」。先后顺序不限，别名只在各自本机生效。
4. **两端**都在「已信任的邻居」看到对方后，各点一次「检查连接」。双方都显示连接成功，才说明两个方向此刻均可直连。「已信任」或上次验证时间本身不能说明当前在线。
5. 在「会话目录」中，本机默认不共享任何会话。勾选会话并保存后，邻居下一次目录同步会看到公开名片；公开名称可选，名称冲突会被拒绝。可用节点限定短码（例如 `dev:@VX7C4`）向该会话直发。

![网络管理页：隔离测试实例配对后显示一个已信任的邻居](../assets/network.png)

截图来自同一台 Windows 电脑上两个独立的路由进程，使用回环地址和临时端口。跨电脑时请使用各自的局域网地址。

## 只用命令行完成同样的操作

表中尖括号及其中内容要替换为实际 UUID。`requestId` 取自 `Pending requests` 中方向后的 UUID；`nodeId` 取自对方的 `Local node`。两者用途不同。

| 顺序 | 电脑 | 执行命令 |
| --- | --- | --- |
| 1 | A | `npm run network -- enable 192.168.1.2` |
| 2 | B | `npm run network -- enable 192.168.1.3` |
| 3 | B | `npm run network -- invite` |
| 4 | A | `npm run network -- pair 192.168.1.3` |
| 5 | 两端 | `npm run network -- status`，将各自的 `Peer node`、`Peer fingerprint` 与另一台的 `Local node`、`Local fingerprint` 完整比对 |
| 6 | A | `npm run network -- confirm <requestId> dev` |
| 7 | B | `npm run network -- confirm <requestId> desk` |
| 8 | A | `npm run network -- probe <B的nodeId>` |
| 9 | B | `npm run network -- probe <A的nodeId>` |

共享和同步名片：

```powershell
npm run network -- share @VX7C4 reviewer
npm run network -- sync
npm run network -- unshare @VX7C4
```

`share` 只发布 `address`、产品、短码、在线状态和可选公开名称。公开名称单独设置，不会发布[本机昵称](windows.md#nicknames)、原生会话 ID、项目路径、绑定信息、token 或历史消息。`sessions` 和网络控制台会把远端记录标为 `remote`，`sendable` 表示最近的可达及在线提示。

自定义端口放在 IP 后，例如 `npm run network -- pair 192.168.1.3 43200`。拒绝请求用 `npm run network -- reject <requestId>`。PowerShell 脚本可用 `npm.cmd --silent run network -- status --json` 读取结构化状态。

## 直连投递与升级

发送方先在本机落盘。每个收件人一次只传一条，同一邻居最多两条在途，全局最多八条。新消息触发调度，连接故障后由每两秒一次的恢复扫描重试。目标节点落盘后返回 ACK；源端的 `remote-node-accepted` 不表示模型已读。连续消息可复用已经验证身份的连接，旧邻居仍支持逐条连接。

升级到数据库 v7 时，旧库先备份。本机消息和已确认投递保持原状态。旧版未保存授权代次的远端待发消息转为 `unknown / remote-grant-expired`；请先核对目标端记录，再决定是否以新请求重发。撤销后重新授权不会复活旧信封。

运行 `npm run bench:relay` 可在随机端口复测。每行 JSON 的耗时数组依次为 P50、P95、P99（毫秒）；`http` 为本地请求耗时，`durableAck` 到源端写回远端确认，`input` 到模拟 SDK 接收输入。两个节点在同一进程，使用独立临时 SQLite 数据库、真实回环 HTTP 和 TLS，不调用模型。默认每条正文 256 字节。

2026-12-25 同机对照（Windows、Node 24.0.2，单轮，非额定容量）：

| 负载 | 调整前 | 调整后 |
| --- | ---: | ---: |
| 每秒 10 条，共 50 条，远端确认 P95 | 41.3 ms | 22.0 ms |
| 64 条，8 路请求发给同一收件人，确认 P95 | 1073.9 ms | 522.2 ms |
| 64 条分给 8 个收件人，确认 P95 | 1179.5 ms | 521.4 ms |
| 48 个请求同时提交，完成数 | 32/48 | 48/48 |
| Qoder 默认轮询，16 条全部进入模拟输入流 | 16.73 s | 1.45 s |

这些数据不包含模型生成时间，也未模拟真实局域网延迟。空闲时 Qoder 首条消息仍可能等一次轮询（默认 1 秒）。

## 排障与维护

| 现象或操作 | 处理方法 |
| --- | --- |
| 页面只显示「仅限本机管理」 | 在该机重新运行 `npm run network -- open`。若提示连接不到管理接口，先用 `npm run status` 检查本机路由器是否已启动。 |
| 无法监听或连接 | 用 `npm run network -- status` 核对两端实际监听的本机地址和端口，检查端口占用及两端防火墙是否允许对方访问所选 TCP 端口。本机管理端口 `43129` 不用于配对。 |
| `invite-closed` 或 `request-expired` | 先查看两端待处理请求。邀请已用完或过期时由 B 重新邀请；请求过期后需重新发起并核对身份。 |
| 确认中断，仅一端保存了邻居 | 若另一端仍有待配对请求，在过期前点「重试确认」或用原请求 ID 和原别名再次 `confirm`。若已过期，在保留邻居的一端撤销旧记录，再重新配对。 |
| B 换到 `192.168.1.4` | B 先关闭局域网，再选择新地址启用。A 在邻居卡片修改地址并「检查连接」，或执行 `npm run network -- probe <B的nodeId> 192.168.1.4`。只有验证原身份成功才会保存新地址。 |
| 临时停用或解除关系 | `npm run network -- disable` 停止监听并清除临时请求，保留已信任的邻居。要解除关系，点「撤销信任」或执行 `npm run network -- revoke <对方nodeId>`，只在本机生效；另一端需独立清理。 |

局域网默认关闭。启用后，本机在 `%LOCALAPPDATA%\Sesswire` 下用 `network.sqlite` 保存监听设置、邻居和变更记录，`network.identity` 保存证书与私钥。重启会恢复已保存的配置，未完成的邀请和请求不会恢复。若重启时网卡尚未就绪或端口被占用，本机路由优先启动，组网监听从 5 秒开始退避重试，最长间隔 60 秒。两台机器各自保管身份文件和数据库，无需互拷这些文件或任何 token。更多设计见[局域网互联](../lan-peering.md)。
