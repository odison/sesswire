# Copilot CLI 状态栏接入约定

供后续安装器使用。本轮不修改 Copilot 设置。消息投递继续用 `mode: 'immediate'`，自动加入仍由原有开关控制。

## 保存与启用

1. 从用户当前的 Copilot 配置读取完整的 `statusLine`，记录该键是否存在，分别保存即将修改的字段的原值、存在性与安装后值。保留 `padding`、其他无关字段和用户的底栏显示选择。遇到不认识的格式、同名文件来源不明、用户已隐藏自定义底栏或无法保留原命令时，保留现状并提示使用身份工具。
2. 按 [本地数据路径](../src/runtime/config.js) 解析当前用户的 Sesswire 数据目录。Windows 默认是 `%LOCALAPPDATA%\Sesswire`。把原始命令原封不动存入该目录的 `copilot-statusline.json`，使用无 BOM 的 UTF-8 JSON，例如 `{"command":"node my-status.cjs"}`。无原命令时不创建此文件。文件应仅当前用户可读写、原子替换，不得记录命令内容到日志。原命令是用户授权的可执行配置，不能从会话输入、项目目录或路由器获取。重复安装时沿用已保存的原命令，禁止把包装命令自身存为原命令。
3. 将 `statusLine.command` 设为 Node 24+ 运行 [statusline.js](../src/adapters/copilot/statusline.js) 的命令，使用安装目录中的稳定绝对路径。按平台 shell 分别引用两个路径，再用 JSON 序列化器写入。Windows 配置示例见下。保留原有刷新周期。若原来只在事件发生时刷新，建议设置 `refreshInterval` 为 1 秒以便空闲时更新，并告知用户这也会定期执行原命令。原命令成本较高时可选择较长周期或仅事件刷新。

```json
{
  "statusLine": {
    "type": "command",
    "command": "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Users\\Example\\AppData\\Local\\Sesswire\\app\\current\\src\\adapters\\copilot\\statusline.js\"",
    "refreshInterval": 1
  }
}
```

## 运行与撤销

- 扩展按 `joinSession` 返回的 UUID 在 `copilot-status/<会话 UUID>/<写入方 UUID>.json` 独立发布快照。目录在 Windows 使用仅当前用户可访问的 DACL，在 POSIX 使用 0700，文件为 0600。只保存显示字段、状态和更新时间。每 500 毫秒检查共用客户端快照，心跳或连接变化后原子替换。文件不提供加入或投递权限。
- 包装命令只按标准输入 JSON 的顶层 `session_id` 查询同一 UUID 下的状态，优先显示有效绑定。缺失、无效或满 15 秒的记录视为断开。正常退出删除自身文件，异常终止可能留下过期文件。原命令和 Sesswire 都只在 Copilot 刷新时更新。
- 原命令用平台 shell 运行，标准输入按字节转交。成功时保留原标准输出及换行，必要时补一个换行，再打印 Sesswire。命令失败或超过 2 秒，只打印 Sesswire。包装命令不输出原命令的错误流。启用前请核对原命令是否依赖更长执行时间。
- 撤销时按字段比较当前值和记录的安装后值。只还原相符的字段。原先不存在的字段才删除，保留用户后续改动和其他设置。确认不再引用包装器后，删除本次安装管理且未被用户修改的命令文件。若用户已改动配置，提示检查，避免覆盖。
