# 发送补丁（EpointMsg 客户端 MCP 扩展）

客户端默认的 MCP 只有 4 个只读工具，面板要发送消息就必须给客户端补一个 `send_message`。

补丁只做三件事，全部在 `src/modules/mcp/` 下：

| 文件 | 改动 |
|---|---|
| `mcp-tools.js` | 增加 `send_message` 工具定义、`executeSendMessage()`、执行分支与 IPC 回复通道 |
| `mcp.render.js` | 增加 `mcp:send-message` 监听与 `sendMessageFromSDK()`（走 v2 兼容层 `RongIMLib.RongIMClient`） |
| `mcp-allowlist.js` | 增加与 Origin 白名单分离的发送白名单 `mcpSendAllowlist` |

## 用法

```bash
# 查看状态（不需要关闭客户端）
node scripts/patch-mcp/status.js

# 打补丁：请先完全退出客户端
node scripts/patch-mcp/apply.js
node scripts/patch-mcp/apply.js --force     # 自动结束客户端进程后继续

# 回滚到最近一次备份
node scripts/patch-mcp/revert.js
node scripts/patch-mcp/revert.js --list
```

安装目录默认自动探测；换过安装位置时用环境变量指定：

```bash
set EPOINT_MSG_DIR=C:\Users\you\AppData\Local\Programs\EpointMsg
```

## 安全

- 打补丁前会把 `app.asar` 备份成 `app.asar.bak.<时间戳>`，`revert.js` 从最近一次备份恢复；
- 新 asar 先写临时文件、校验文件数与三处补丁都生效后再替换，失败即删除临时文件；
- 补丁只在锚点存在时写入，客户端升级导致源码变化会直接报错中止，不会写出半截文件；
- 发送走 `RongIMLib.RongIMClient.getInstance().sendMessage(...)`，**不要**改成业务层 `RongIM.dataModel.Message.send`（会返回 `lib-35005`）；
- 正文末尾强制追加 `—— 本消息由 AI 助手代发`（`markAi` 默认为 true）。

## 发送后本机回显

补丁在发送成功后会在**页面上下文**把这条消息补进客户端会话缓存（只写内存，不写 SDK 本地库，重启后由服务端历史补回，不会重复）：

1. `webFrame.executeJavaScript` 注入到页面——preload 里的 `window` 是 `global`，看不到页面业务层的 `window.RongIM`，直接调用会静默失效；
2. 用 `Message.get({...position:2})` 按正文回查该会话最新一条我方消息（SDK 的 onSuccess 不回传 messageId）；
3. `Message._push(msg)` + `Conversation.observerList.notify(null, null, msg)` 触发聊天窗渲染。

注意：`epointmessage`（文件助手）等系统会话的聊天窗不响应此通知，普通私聊/群聊正常。

## 客户端升级后

升级会覆盖 `app.asar`，补丁丢失。重新执行 `status.js` 确认状态、`apply.js` 重打即可。
若 `apply.js` 报「锚点缺失」，说明客户端源码结构变了，需要按新源码更新 `patches.js` 的锚点。
