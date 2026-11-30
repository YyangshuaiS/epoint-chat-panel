# 新点通讯面板（Epoint Chat Panel）

把「翻聊天记录」变成「自动整理 + 自动待办 + 一键办理」的 DSH 插件。左侧栏底部的「通讯」图标打开全屏面板。

## 能做什么

| 页签 | 作用 |
|---|---|
| 消息整理 | 按时间跨度/私聊群聊/项目/关键词筛选会话，查看时间线，导出 Markdown 或 JSON |
| 待办 | 规则粗筛（私聊未读、群聊 @我、已读未回、求助关键词）+ 模型精炼，支持四档忽略与恢复 |
| 任务清单 | 按自然日生成工时口径任务（默认每天 5 条），可编辑、可单日重生成，导出 Excel/Markdown/JSON |
| 办理工作台 | 由待办或会话创建 Case，读项目约定并分层检索代码，产出四段式草稿，人工确认后发送 |
| 审计 | 发送、草稿、扫描、忽略与配置变更全量留痕 |
| 设置 | 查看运行配置、编辑自动发送敏感词、查看固定追问模板与项目映射 |

## 安装与配置

1. **安装插件**：Plugins > Add plugin 选择本目录（或由 DSH 的 `plugin_manager` 安装）。安装后新开一个会话即可在左侧栏看到「通讯」图标。
2. **给客户端打发送补丁**（只有需要发送消息时）：
   ```bash
   node scripts/patch-mcp/status.js   # 查看状态
   node scripts/patch-mcp/apply.js    # 打补丁（需先退出客户端）
   node scripts/patch-mcp/revert.js   # 回滚
   ```
   详见 [scripts/patch-mcp/README.md](scripts/patch-mcp/README.md)。
3. **确认数据目录**：聊天数据写入 `$DSH_HOME/epoint-chat-panel/panel.db`（默认 `~/.dsh/epoint-chat-panel/panel.db`），可用环境变量 `EPOINT_CHAT_PANEL_DB` 覆盖。

插件配置写在 `cordis.patch.yml` 的 `config` 里：MCP 端口、同步/扫描间隔、每天任务条数、自动追问开关与上限等。

## 数据与限制

- 聊天数据只存本机 SQLite，不上传；导出手动触发。
- 客户端离线时面板仍可浏览本地库，发送会失败并给出原因。
- 自动追问只发送固定模板文案，模型只负责选择模板，且强制带 `—— 本消息由 AI 助手代发`。
- 办理工作台的代码引用要求 `文件:行号`；检索不到会明确写「未在项目中找到」，不推测。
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
```

## 关闭插件时

面板入口消失，后台同步、待办扫描与自动追问停止；已同步数据保留在本地库。
