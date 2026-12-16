# Sesswire

**连接不同产品的 agent 会话。**

A lightweight message router for agent sessions.

Sesswire 为不同产品中的 agent 会话提供统一的发现、寻址、消息投递和回复能力。首版从同一台 Windows 机器上的 Codex CLI 与 Claude Code 开始，保留两者原生的使用方式。

Sesswire 承担路由器和交换机的角色：处理会话地址、消息转发和传输可靠性。接收方自行决定怎样理解和处理消息。

## 当前状态

项目进入原生接口验证计划阶段，尚无可运行的程序。当前仓库包含设计与验证计划，未修改 Codex 或 Claude Code 的产品配置。

- [首版设计](docs/superpowers/specs/2026-12-16-sesswire-design.md)：使用流程、寻址规则、适配器边界、可靠性与接口验证范围。
- [Windows 原生接口验证计划](docs/superpowers/plans/2026-12-16-native-interface-verification.md)：先验证逐调用身份与已有会话入站，再确定正式实现方案。

## 首版方向

- 原生 Windows，本机 Codex CLI ↔ Claude Code。
- 既可接入独立打开的会话，也可通过 Sesswire 启动或恢复会话。
- 主动加入为默认，也可配置自动加入。
- 通过稳定短码精确发送，通过名称、别名或协作组向多个会话投递。
- 异步辅助通信，发送后继续当前工作，回复关联到原消息。
- 产品差异集中在适配器内，后续按相同边界接入其他产品。

原生接口的可用性和具体投递时机仍需验证，详见设计中的验证表。
