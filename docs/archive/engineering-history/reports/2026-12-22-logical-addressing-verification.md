# Sesswire 本机逻辑地址验收记录

日期：2026-12-22

本轮把本机协作 scope、逻辑名称和显式组接入现有路由核心。适配器继续只提供会话身份和原生入口，路由器负责解析、受理和投递记录。现有真实演示目录没有迁移，验收使用临时 SQLite 实例。

## 已验证行为

- 稳定会话地址继续由 `(product, namespace, nativeId)` 保持，短码跨 leave、重启和运行时替换不变。
- 目标支持精确短码、裸逻辑名和 `scope/name`。逻辑段先做 NFKC 规范化；拉丁字母大小写不敏感；未知和未授权名称统一返回 `target-not-found`。
- 独立 `admin.token` 只允许本机管理接口修改 scope、成员、默认 scope 和名称。adapter token、observer token 不能调用管理接口。
- scope 和名称写入使用 expectedVersion 比较后写入。名称删除留下墓碑，重建不会回到旧版本。组成员去重且只能引用本 scope 成员。
- 发送受理在同一 SQLite 事务中固定解析结果和收件人。名称之后换人不会改投已经受理的消息；相同发送者和 requestId 在 30 天窗口内重放原回执，参数变化返回 `request-id-conflict`。
- 组投递逐目标记录 `pending` 或 `failed/recipient-left`。有效成员仍可排队；零有效成员返回 `empty-group`。
- 显式 leave 取消 pending 和 prepared 投递，并撤销这些尚未提交记录的参与资格。started 交接保留 unknown/accepted/failed 的原有安全恢复语义。重加后只接收新消息。
- reply 仍然按原消息参与者地址回送。退出的发送方返回 `recipient-left`；退出后重加的真实收件人可以回复此前实际参与的消息。
- Codex MCP、Claude Code hook 和 Qoder SDK 的 `sesswire_send` 接受 `@短码`、裸逻辑名、限定逻辑名和组名，并保留完整受理回执字段。

## 验证命令

```powershell
node --test
```

结果：**140 tests passed, 0 failed**。覆盖旧版 v1/v2 数据库迁移、路由和投递恢复、适配器集成、管理凭据隔离、名称解析、CAS、组部分失败、幂等重放、显式 leave 和只读控制台。

## 本机配置示例

```powershell
node .\src\cli\index.js sessions
node .\src\cli\index.js scope set project 0 '@9M955,@VX7C4' '@9M955'
node .\src\cli\index.js name set project 总负责人 0 unicast '@VX7C4'
node .\src\cli\index.js name set project 开发组 0 group '@9M955,@VX7C4'
node .\src\cli\index.js scope show project
```

随后适配器可以直接使用 `总负责人` 或 `开发组`，也可以写 `project/总负责人` 消除默认 scope 歧义。

## 当前边界

这版仍是单机路由。跨机器节点认证、前缀和下一跳表、跨节点消息转发、优先级、自动改投、消息 TTL 和自动回复限深没有实现。现有正在运行的演示进程不会热加载新代码；要实测本轮能力，应在停止旧实例后，用隔离目录启动新的 Sesswire 实例并重新附着适配器。
