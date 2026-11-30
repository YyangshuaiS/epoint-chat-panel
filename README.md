# 新点通讯面板（Epoint Chat Panel）

把「翻聊天记录」变成「自动整理 + 自动待办 + 一键办理」的 DSH 插件。

入口有两处：对话标题栏左上角的「通讯」按钮，或左侧栏「更多」菜单里的「通讯面板」。点开后主区域整页切换到面板（不是浮层），面板内点「返回对话」或按 Esc 回到对话。

## 能做什么

| 页签 | 作用 |
|---|---|
| 消息整理 | 按时间跨度/私聊群聊/项目/关键词筛选会话，查看时间线；可导出 Markdown 或 JSON |
| 待办 | 规则粗筛（私聊未读、群聊 @我、已读未回、求助关键词）+ 模型精炼，支持四档忽略与恢复 |
| 任务清单 | 按自然日生成工时口径任务（默认每天 5 条），可编辑、可单日重生成，导出 Excel / Markdown / JSON |
| 办理工作台 | 由待办或会话创建 Case，读项目约定并分层检索代码，产出四段式草稿，人工确认后发送 |
| 审计 | 发送、草稿、扫描、忽略、配置变更全量留痕 |
| 设置 | 查看运行配置、编辑自动发送敏感词、查看固定追问模板与项目映射 |

## 安装与配置

1. **安装插件**：Plugins > Add plugin 选择本目录（或由 DSH 的 `plugin_manager` 安装）。安装后刷新页面即可看到入口。
2. **给客户端打发送补丁**（只有需要发送消息时）：
   ```bash
   node scripts/patch-mcp/status.js          # 查看状态
   node scripts/patch-mcp/apply.js           # 打补丁（需先退出客户端）
   node scripts/patch-mcp/apply.js --dry-run # 只生成并校验，不替换
   node scripts/patch-mcp/revert.js          # 回滚
   ```
   详见 [scripts/patch-mcp/README.md](scripts/patch-mcp/README.md)。
3. **确认数据目录**：聊天数据写入 `$DSH_HOME/epoint-chat-panel/panel.db`（默认 `~/.dsh/epoint-chat-panel/panel.db`），可用环境变量 `EPOINT_CHAT_PANEL_DB` 覆盖。

插件配置写在 `cordis.patch.yml` 的 `config` 里：MCP 端口、同步/扫描间隔、每天任务条数、自动追问开关与上限等。

## 数据流向（务必了解）

- 聊天原文**只写入本机 SQLite（`$DSH_HOME/epoint-chat-panel/panel.db`）**，不同步到任何服务器；导出手动触发。
- 但下面三个动作会把**相关消息原文**发送给 DSH 配置的模型提供商：待办精炼、任务清单生成、办理草稿。这是功能本身的代价；如果消息里有不便外发的客户名、金额或编号，请先在设置页维护敏感词，或避免对相关会话使用这些功能。
- 发送走本机 EpointMsg 客户端，正文强制带「—— 本消息由 AI 助手代发」。
- 自动追问只在「办理工作台」点【改为追问】时触发：仅同事会话、命中固定模板、频率未超限、正文不含敏感词时才会真正发出；其余情况都会拒绝并给出原因（可在审计页查看 `send.auto.skipped`）。
- 客户端离线时面板仍可浏览本地库，发送会失败并给出原因。

## 已知限制

- 办理工作台的代码引用要求 `文件:行号`；检索不到会明确写「未在项目中找到」，不推测。代码检索为文本级（不是 AST），大仓库单次检索约 1 秒级。
- 群成员姓名靠客户端 `get_profile` 补全，首次同步后可能仍有部分历史消息显示 ID 片段。
- 客户端升级会覆盖 `app.asar`，补丁会丢失，需要重跑 `apply.js`。
- 扫描待办与生成任务清单会调用模型，条数越多耗时越长。

## 目录

```
index.js              Host 入口：装配服务、HTTP 路由、定时器、agent 工具
client.js             面板 UI（浏览器端）
src/bridge/           MCP 客户端与令牌解密
src/store/            SQLite（node:sqlite）与迁移
src/sync/             会话/消息增量同步
src/parse/            消息类型渲染
src/engine/           待办、任务清单、消息整理、模型调用
src/case/             办理工作台与代码检索
src/send/             发送、模板、限流与审计
src/api/              面板调用的操作分发
scripts/patch-mcp/    客户端发送补丁工具
docs/VERIFY.md        验收记录（对照需求文档第 13 章）
```

## 关闭插件时

面板入口消失，后台同步、待办扫描停止；已同步数据保留在本地库。
