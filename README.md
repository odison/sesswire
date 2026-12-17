# Sesswire

**连接不同产品的 agent 会话。**

A lightweight message router for agent sessions.

Sesswire 为不同产品中的 agent 会话提供统一的发现、寻址、消息投递和回复能力。首版从同一台 Windows 机器上的 Codex CLI 与 Claude Code 开始，保留两者原生的使用方式。

Sesswire 承担路由器和交换机的角色：处理会话地址、消息转发和传输可靠性。接收方自行决定怎样理解和处理消息。

## 当前状态

项目处于原生接口验证阶段，已有可运行的独立探针和无需登录的本地自检。2026-12-17 沿用现有中转站配置，已验证 Codex 真实会话身份及一次 queue 入站和模型观察；Claude Code 的 polling mod 已完成原生受理、模型观察、同目录双会话定向投递，以及一次 /clear 后的身份更新和投递。详细证据与限制见验证记录。

正式路由核心尚未实现。忙时行为、离线与恢复、未配置会话的热接入，以及最终 Codex ↔ Claude Code 往返仍在验证范围内。

- [首版设计](docs/superpowers/specs/2026-12-16-sesswire-design.md)：使用流程、寻址规则、适配器边界、可靠性与接口验证范围。
- [Windows 原生接口验证计划](docs/superpowers/plans/2026-12-16-native-interface-verification.md)：先验证逐调用身份与已有会话入站，再确定正式实现方案。
- [探针使用说明](tools/native-probe/README.md)：本地自检、独立测试配置、原生启动与证据观察。
- [验证记录](docs/superpowers/reports/2026-12-16-native-interface-verification.md)：已运行的检查、实际证据与待验证项。

## 首版方向

- 原生 Windows，本机 Codex CLI ↔ Claude Code。
- 既可接入独立打开的会话，也可通过 Sesswire 启动或恢复会话。
- 主动加入为默认，也可配置自动加入。
- 通过稳定短码精确发送，通过名称、别名或协作组向多个会话投递。
- 异步辅助通信，发送后继续当前工作，回复关联到原消息。
- 产品差异集中在适配器内，后续按相同边界接入其他产品。

原生接口的可用性和具体投递时机仍需验证，详见设计中的验证表。
