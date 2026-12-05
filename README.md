# 新点通讯面板（Epoint Chat Panel）

把「翻聊天记录」变成「自动整理 + 自动待办 + 一键办理」的 DSH 插件。

入口在左侧栏的面板行「通讯面板」（与「插件」「自动化任务」并列）。点开后主区域整页切换到面板（不是浮层），面板内点「返回对话」或按 Esc 回到对话。

## 能做什么

| 页签 | 作用 |
|---|---|
| 事项 | 新消息增量分析成「需要我推进的事」：一件事只有一张卡，补充消息更新原卡；左侧队列 + 右侧原位办理，直接写短回复并发送 |
| 消息整理 | 按时间跨度/私聊群组/项目/关键词筛选会话，查看时间线；可导出 Markdown 或 JSON |
| 任务清单 | 按自然日生成工时口径任务（默认每天 5 条），**工作内容按日报口径陈述，不出现「谁反馈了什么、我做了什么」**；表格带具体联系人或群名来源，可编辑、可单日重生成，导出 Excel / Markdown / JSON |
| 审计 | 分析、事项状态变更、草稿、发送、忽略、配置变更全量留痕 |
| 设置 | 查看运行配置、编辑自动发送敏感词、查看固定追问模板与项目映射 |

### 事项的几个关键规则

- **同一事项只有一张活跃卡**：补充截图、报错、复现步骤都并入原卡；只有可区分的新主题才新建，同群可并存多个事项。
- **@ 我优先**：群里 @我、回复我的消息、明确指派我，即使在免打扰群也会进主队列，只降低提醒强度；普通求助只进「关注」摘要。
- **老消息不制造待办**：常规回看 24 小时、直接找我 72 小时；迟到入库的历史消息只记过期，7 天无活动的事项自动归档（可一键恢复，不会抑制以后的新消息）。
- **历史上下文随卡保留**：建卡时把触发消息之前的同会话记录挂到事项，旧卡重载时自动补齐；详情和草稿都能看到之前提供的页面地址、报错和截图，不会只拿最后一条消息分析。
- **按人员认项目**：在「设置 → 人员与项目」里选项目、填姓名或 userId 就能加人（也会同步到项目映射的 `members`，两种改法等价），可随时删改。这个人的私聊、以及包含他的群聊里提的问题，默认就是这个项目的问题；办理时直接在该项目的项目层/省版层/产品层里检索代码，证据落在「内部诊断 → 项目代码排查」里。
- **发送前有版本保护**：正文默认 200 字以内、追问 80 字以内；事项有新消息导致草稿过期、正文超长、目标会话不一致都会被拦住，人工确认后才能继续。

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
3. **确认数据目录**：聊天数据默认写入 `$DSH_HOME/epoint-chat-panel/panel.db`（即 `~/.dsh/epoint-chat-panel/panel.db`），可在设置页或 `cordis.patch.yml` 里改，环境变量 `EPOINT_CHAT_PANEL_DB` 只作兜底。

### 配置项（换一台机器 / 换一个人用）

面板左下「设置」里可以直接编辑全部配置项，保存后写入本地库 `settings.runtimeConfig`。优先级：**面板保存 > `cordis.patch.yml` 的 config > 内置默认值**。

| 分组 | 配置项 | 说明 |
|---|---|---|
| 连接与位置 | `clientDir` | 通讯客户端安装目录（含 `resources/app.asar`）；留空自动探测 |
| | `settingPath` | 客户端 `setting_rong.json`（MCP 令牌来源）；留空自动探测 |
| | `mcpHost` / `mcpPort` | 客户端内置 MCP 服务地址，默认 `127.0.0.1:9527` |
| | `dataDir` | 插件数据目录（panel.db / 日志 / 导出）；**改完需重载插件** |
| | `dbPath` | 消息数据库文件，可填 .db 或目录；**改完需重载插件** |
| 模型 | `llmProvider` / `llmModel` | 从 DSH 当前模型目录下拉选择；都选「跟随默认」= 不固定 |
| | `llmReasoningEffort` | 按所选模型支持的档位下拉；任务清单必须选不推理档 |
| 节奏 | `syncIntervalSec` / `analysisIntervalSec` | 同步与分析间隔（秒），下一轮生效 |
| 阈值 | `historyWeakHours`、`historyDirectHours`、`idleExpireDays`、`privateUnreadDelayMin`、`privateReplyDelayMin`、`attentionDays` | 回看窗口、私聊静默与归档天数 |
| 任务清单 | `perDayTasks` / `keepWeekend` | 每天条数、是否含周末 |
| 自动追问 | `autoFollowup` / `autoFollowupDailyLimit` / `autoFollowupCooldownMin` | 开关、单会话每日上限、冷却 |
| 归属 | `projectByMember` | 是否按「项目配置的人员」判断消息归属（默认开启）；关掉后只按文本关键词认项目 |
| | 人员与项目 | 设置页卡片：按项目增删人员（姓名 / 别名 / userId），保存即生效并自动重算存量事项的归属 |
| 数据 | `projects` / `followupTemplates` | JSON 数组，设置页可直接编辑。`projects` 的每项可加 `members`（姓名 / 别名 / userId），决定人员归属与代码检索范围 |

换机器最常要动的是「客户端安装目录」和「数据目录」两项；其余留空即按默认规则自动探测。改动写在 `src/config.js` 的 `CONFIG_FIELDS`（白名单），校验规则与面板表单同源。

## 数据流向（务必了解）

- 聊天原文**只写入本机 SQLite（`$DSH_HOME/epoint-chat-panel/panel.db`）**，不同步到任何服务器；导出手动触发。
- 但下面三个动作会把**相关消息原文**发送给插件固定的官方 DeepSeek API：事项分析（只带当前消息与会话内少量上下文）、任务清单生成、办理草稿。这是功能本身的代价；如果消息里有不便外发的客户名、金额或编号，请先在设置页维护敏感词，或避免对相关会话使用这些功能。
- 发送走本机 EpointMsg 客户端，正文强制带「—— 本消息由 AI 助手代发」。
- 自动追问只在「办理工作台」点【改为追问】时触发：仅同事会话、命中固定模板、频率未超限、正文不含敏感词时才会真正发出；其余情况都会拒绝并给出原因（可在审计页查看 `send.auto.skipped`）。
- 客户端离线时面板仍可浏览本地库，发送会失败并给出原因。

## 已知限制

- 「包含某人的群聊」靠本地消息记录证明：只有在这个群里发过言的人才能被识别（客户端没有群成员列表接口）；从没发过言的人无法据此归属项目，此时退回文本关键词判断。
- 办理工作台的代码引用要求 `文件:行号`；检索不到会明确写「未在项目中找到」，不推测。代码检索为文本级（不是 AST），大仓库单次检索约 1 秒级。
- 群成员姓名靠客户端 `get_profile` 补全，首次同步后可能仍有部分历史消息显示 ID 片段。
- 客户端升级会覆盖 `app.asar`，补丁会丢失，需要重跑 `apply.js`。
- 事项分析与生成任务清单会调用模型，条数越多耗时越长；分析是按消息增量进行的，成本与「新增未分析消息数」相关，而不是与历史总量相关。
- 升级到 v3 schema 时首次启动会自动备份旧库到 `<数据目录>/backup/`；旧待合并卡用 `node scripts/migrate-items.mjs` 预览后再 `--apply`。

## 目录

```
index.js              Host 入口：装配服务、HTTP 路由、定时器、agent 工具
client.js             面板 UI（浏览器端）
src/bridge/           MCP 客户端与令牌解密
src/store/            SQLite（node:sqlite）与迁移
src/sync/             会话/消息增量同步
src/parse/            消息类型渲染
src/engine/           事项引擎、待办查询、任务清单、消息整理、规则、模型调用
src/case/             办理工作台（短回复草稿）与代码检索
src/send/             发送、模板、限流与审计
src/api/              面板调用的操作分发
scripts/patch-mcp/    客户端发送补丁工具
scripts/selftest-*.mjs  自检夹具（临时库 + mock，不碰真实数据）
scripts/migrate-items.mjs  旧待办保守合并（预览 / --apply）
docs/VERIFY.md        验收记录（对照需求文档第 13 章）
docs/plans/2026-12-01-todo-workbench-redesign-实施记录.md  本轮实施记录
```

## 关闭插件时

面板入口消失，后台同步、待办扫描停止；已同步数据保留在本地库。
