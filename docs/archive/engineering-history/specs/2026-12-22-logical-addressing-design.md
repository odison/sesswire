# Sesswire 本机逻辑地址第一版

本轮目标是允许会话直接发送给 `总负责人`、`开发组`，同时继续支持精确短码。Sesswire 负责解析、持久受理和投递证据，接收产品自行决定如何处理任务。

## 身份和作用域

稳定身份仍为 `(product, namespace, nativeId) → address`。namespace 是产品身份存储边界，协作 scope 由本机管理员明确建立，不能根据目录、显示名称或模型提供的字段推测。默认加入的会话也不能自行取得 scope 成员或管理权限。

裸名称只在发送方默认 scope 查找；只有一个 scope 时可直接使用，无默认且有多个 scope 时返回 target-not-found。跨 scope 必须写 `scope/name`，并要求发送者是该 scope 的成员。未找到和无权访问均返回相同的 404。短码继续精确匹配，无泛洪。scope 和 name 经 NFKC 规范化，ASCII 拉丁字母忽略大小写，每段 1–64 个 Unicode 字符，首字符为字母或数字，其后允许字母、组合标记、数字、点、下划线和连字符。

## 所有权、版本和组

独立 admin.token 对应本机 scope owner `local-admin`；adapter 和 observer 凭据不能修改目录。scope、成员、默认 scope 和名称通过管理 CLI/API 配置。成员替换与名称变更都比较 expectedVersion。删除保留名称墓碑；重建继续递增版本。所有写入保留审计记录。单 scope 最多 256 成员，显式组最多 256 个去重稳定地址，不允许嵌套组。名称目标必须属于其 scope，移除仍被名称引用的成员必须先修改名称。

## 受理事务和幂等

BEGIN IMMEDIATE 内先查 `(senderAddress, requestId)`，再校验 joined、解析名称和写入消息及 deliveries。受理时固定收件人、scope、名称版本和 mode，修改映射不改变旧消息或回复路由。requestId 和消息 ID 分开存储；为兼容旧调用，首次消息 ID 优先沿用未占用的 requestId，发生跨发送者碰撞时分配独立 UUID。

幂等窗口为路由器首次持久记录后 30 天，不滑动续期。规范请求摘要包含操作、规范目标、原样正文、replyTo；只存 SHA-256 摘要，不复制正文。相同请求返回首次受理回执或确定拒绝，不同参数返回 409。未找到、目标退出、空组等确定拒绝也固定；格式错误、存储失败不留结果。到期请求 ID 可再用，但用户应始终生成 UUID；消息历史和幂等保留是独立概念。

## 投递和退出

joined 决定收件资格，online 仅表示租约状态。离线但 joined 正常排队。组中退出成员保留 failed/recipient-left 记录，其余成员正常受理；零有效成员返回 empty-group，不创建全失败消息。回执明确 recipientCount、queuedCount、failedCount、逐目标状态和解析依据。回执是首次受理快照，status 返回当前状态。

显式 leave 完全退出，禁止新 send/reply；同一稳定身份 join 后可收新消息。leave 与 start 使用同一存储事务互斥，只取消 pending 或 prepared；已 started 的 unknown 可由原 attempt 首次补报，已接受消息不可撤回。取消后的旧消息不会重加复活。普通断线和运行时替换继续按原恢复规则处理。

历史参与者 leave 后仍可查询历史；真正收件人重加后可回复退出前的消息。受理时因 recipient-left 而跳过的组成员不因此获得历史查询或回复权；后续 leave 取消的消息只保留既有参与关系。组回复仅回原发送者，原发送者退出时返回 recipient-left。

## 边界

第一版只做单机名称表及管理入口，不实现跨节点传输、消息优先级、自动改投、消息正文 TTL、自动回复深度或限速。网页控制台继续提供观察，名称管理先用本机 CLI。现有演示实例在本轮测试期间不迁移，所有验收使用隔离实例。
