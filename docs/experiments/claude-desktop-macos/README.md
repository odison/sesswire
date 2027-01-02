# macOS 上的 Claude Desktop 实验插件

在 **Cowork** 新任务里验证 `sesswire-desktop` 0.0.2。普通 Chat 暂不支持。此分支包含插件和识别 `claude-desktop` 的 0.6.0 路由器。主分支提交 `96a7864` 虽然也显示 0.6.0，但缺少这个产品标识。安装器的 `--products claude` 只安装 Claude Code。

## 取包和准备路由器

在 Mac 终端使用 Git、Node.js 24 或更高版本及 npm。另取一份源码，保留原有工作目录。

```sh
git clone --single-branch --branch integrate/claude-desktop-0.6.0 https://github.com/odison/sesswire.git "$HOME/sesswire-desktop-trial"
cd "$HOME/sesswire-desktop-trial"
git rev-parse --short HEAD
shasum -a 256 docs/experiments/claude-desktop-macos/sesswire-desktop-0.0.2.zip
```

[插件 ZIP](sesswire-desktop-0.0.2.zip) 的 SHA-256 应为 `3b7f5ad05229fa3647c1dc8d0aab25771c78238a2b04021de8540ac0d1e8bfbf`。包里只有[插件源码](../../../src/adapters/claude-desktop/)中的清单、Hook 配置和注册脚本。

- **已有本分支路由器**时，检查服务健康后直接上传插件。
- **已有其他版本**时，先按 [Mac 升级说明](../../operations/macos.md#upgrade)保存工作、停服并备份数据。确认可以升级后，在上面的试用源码根目录执行 `sh ./install.sh --non-interactive --confirm-upgrade`。本次使用试用分支，跳过说明里更新 main 的步骤。
- **首次安装且没有已有数据**时，在试用源码根目录执行 `sh ./install.sh --non-interactive`。

按 [Mac 服务说明](../../operations/macos.md#service)检查状态。若后台服务未启动，在安装器输出的 `app/current` 目录执行 `npm run start:background`。同一数据目录只运行一个路由器。

## 验证

1. 在 Claude Desktop 的插件管理页上传上面的 ZIP，确认显示 `sesswire-desktop` 0.0.2 并启用。新建一个 Cowork 任务。插件从本机数据目录读取路由器配置，默认目录为 `~/Library/Application Support/Sesswire`。不要向对话粘贴令牌。
2. 先只调用一次 `sesswire_identity`，记录短码和加入状态。此操作不会加入或收信。工具名可能带宿主前缀。
3. 要验证收发，可以用两个专用的 Cowork 测试任务 A、B。两边分别调用 `sesswire_join`，确认短码不同。A 用 `sesswire_send` 向 B 的短码发送一次测试标记并记录 `messageId`。B 用 `sesswire_receive` 手动领取一次，用收到的 `message.id` 作为 `sesswire_reply` 的 `messageId` 参数回复一次。A 手动领取，核对 `replyTo` 等于原始 `messageId`，到此停止互答。
4. 测试结束要退出时，在测试任务里调用 `sesswire_leave`，再用 `sesswire_identity` 核对 `joined=false` 和 `left=true`。退出会取消等待投递的消息。

插件不会自动加入、轮询或唤醒任务。工具调用之间显示离线是预期行为。`router-upgrade-required` 表示应检查实际运行的路由器版本，`router-config-invalid` 时检查宿主能否访问 Mac 上的配置目录。若结果为 `unknown`，先核对记录，避免重复发送。

请回报 macOS 和 Desktop 版本、分支提交、插件版本、工具是否出现、加入状态和关联回复核对结果。遇到异常时附上具体步骤与脱敏错误，不要附令牌、配置文件或私人对话。
