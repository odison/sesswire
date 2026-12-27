# Copilot CLI 状态栏接入约定

安装器在选择 Copilot 时会按本约定接入状态栏。消息投递继续用 `mode: 'immediate'`，自动加入仍由 `integrations.json` 中的产品开关控制。

## 保存与启用

1. 从用户当前的 Copilot 配置读取完整的 `statusLine`，记录该键是否存在，分别保存即将修改的字段的原值、存在性与安装后值。保留 `padding`、其他无关字段和用户的底栏显示选择。遇到不认识的格式、同名文件来源不明、用户已隐藏自定义底栏或无法保留原命令时，跳过状态栏接入并发出警告，Copilot 的收发接入继续完成。
2. 按 [本地数据路径](../src/runtime/config.js) 解析当前用户的 Sesswire 数据目录。Windows 默认是 `%LOCALAPPDATA%\Sesswire`。把原始命令原封不动存入该目录的 `copilot-statusline.json`，使用无 BOM 的 UTF-8 JSON，例如 `{"command":"node my-status.cjs"}`。无原命令时不创建此文件。文件应仅当前用户可读写、原子替换，不得记录命令内容到日志。原命令是用户授权的可执行配置，不能从会话输入、项目目录或路由器获取。重复安装时沿用已保存的原命令，禁止把包装命令自身存为原命令。
3. 将 `statusLine.command` 设为 Node 24+ 运行 [statusline.js](../src/adapters/copilot/statusline.js) 的命令，使用安装目录中的稳定绝对路径。按平台 shell 分别引用两个路径，再用 JSON 序列化器写入。Windows 配置示例见下。保留原有刷新周期。若原配置没有 `refreshInterval`，安装器写入 `1` 秒并提示用户原命令会每秒执行一次。用户已有的刷新周期不会被改写。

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
- 卸载、回退和中断恢复时按字段比较当前值和记录的安装后值。只还原仍与 Sesswire 写入值一致的字段。原先不存在的字段才删除，保留用户后续改动和其他设置。确认不再引用包装器后，删除本次安装管理且未被用户修改的命令文件。若用户已改动配置，提示检查，避免覆盖。
- 回退到不再提供包装器的版本时，如果用户改过 `statusLine.command` 但它仍指向 Sesswire 包装器，安装器会拒绝回退并保留配置和私密备份。请先恢复有效的原命令，或确认要保留的自定义命令不再引用包装器，再重试回退。
- 原命令可能包含令牌或其他密钥。原始命令只写入当前用户可读的 `copilot-statusline.json` 和受保护的事务备份。命令内容不得进入日志、警告、`integrations.json` 或其他共享记录。重复安装不得把包装命令保存为原命令。
