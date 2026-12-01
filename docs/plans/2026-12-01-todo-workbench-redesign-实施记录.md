# 事项驱动待办 + 原位办理 · 实施记录

> 日期：2026-12-01
> 依据：`docs/plans/2026-12-01-todo-workbench-redesign-design.md`
> 状态：P0–P3 已实现并通过自检；待真实环境重启与灰度

## 1. 一句话

把「每 5 分钟按消息窗口生成卡片」换成「新消息增量分析，同一事项持续更新一张卡片」；
把「进三级办理页看四段式长草稿」换成「选中事项后在右侧直接写短回复并发送」。

## 2. 改了什么

### 2.1 生成模型（P0 / P1）

| 旧行为 | 新行为 | 位置 |
|---|---|---|
| 每轮重扫最近 14 天、每会话取最近 30 条，只用最后一条判断 | 只消费未分析消息队列，每条消息一次自动分析终态 | `src/engine/item-engine.js` |
| 同会话 2 小时窗口 + 标题完全相等去重 | 事项身份 = 锚点消息 + 请求序号（`topic_key`），活跃主题唯一索引兜底 | `src/store/db.js` |
| 免打扰状态同步入库但扫描不读 | 责任分级 + 免打扰矩阵：免打扰群 @我/指派仍建卡，只降提醒 | `src/engine/rules.js` |
| 没有消息级时效闸门 | 弱信号回看 24h、直接找我 72h；迟到消息只记 `expired` | `rules.historicalGate` / `item-engine.enqueue` |
| 模型整批失败时全部兜底建卡 | 只有直接找我（私聊/@我/指派）走规则兜底，其余等待重试 | `item-engine.fallback` |
| 只有 `new/in_progress/replied/dismissed` | 工作状态 `open/waiting/done` + `snoozed/expired/dismissed/merged`，分析状态独立 | `src/engine/todo.js` |

关键点：

- **一条消息只归属一张活跃事项**（`todo_messages` 唯一键 + 写入前检查占用）；
- **一项输入一项决策**：模型返回重复 index 只认第一条，缺失的走兜底，越界/不存在的 `todoId` 一律拒绝；
- **补充消息**（截图、报错原文、复现步骤、页面地址）在同会话有活跃事项时交给模型判断合并，不会被当闲聊丢掉；
- **@ 我优先读结构化字段**：`content.mentionedInfo`（`type=1` 视为 @所有人，不算直接找我），显示名只做兜底；
- **迟到入库的历史消息**只写 `message_analysis.decision='expired'`，不建卡、不写抑制，不影响以后的新事项。

### 2.2 时效与过期

- 默认阈值（`src/config.js`）：`historyWeakHours=24`、`historyDirectHours=72`、`idleExpireDays=7`、私聊未读静默 15 分钟、已读未回 30 分钟。
- `expired`（系统归档，不写抑制）与 `dismissed`（用户明确忽略，写抑制）在数据、文案、审计中完全分开。
- 置顶（`is_pinned`）、有截止时间（`due_at`）、稍后中（`snoozed_until`）的事项不自动过期。
- 面板设置里可调的三项阈值通过 `updateThresholds` 落 `settings.thresholds`，启动时回读。

### 2.3 办理交互（P2）

- 工作页只有两层：左侧事项队列 + 右侧办理区；不再有 Case 页签与三级路由。
- 状态页签：待处理 / 等待 / 稍后 / 关注（关注 = 未进主队列的弱信号摘要）。
- 右侧固定结构：标题与来源 → 「需要我做什么」→ 最近 3 条关键消息（可展开完整时间线）→ 回复框 → 内部诊断（默认折叠）。
- 常规路径两次点击：`办理并生成回复` → `发送到「XX 群」`。人工起草、改为追问、重新生成都是可选分支。
- 键盘：↑/↓ 切换事项、Enter 选中、Ctrl/Cmd+S 保存、Esc 收起诊断、Ctrl/Cmd+Enter 发送预览。
- 空、加载、分析失败、草稿过期、发送失败、结果未知都有持续可见状态；人工文本不随面板刷新丢失。

### 2.4 回复正文（P3）

`drafts` 新结构：

```json
{
  "reply_text": "麻烦发一下具体页面地址和完整报错截图，我定位后回复你。",
  "internal_summary": ["可能涉及附件上传配置"],
  "evidence_json": [{ "relative": "ExampleAction.java", "line": 63, "text": "..." }],
  "missing_json": ["页面地址", "完整报错"],
  "based_on_version": 12,
  "mode": "answer"
}
```

- **只有 `reply_text` 进入发送框**；证据、内部结论、待确认项留在诊断区。
- 硬上限：普通答复 200 字、追问 80 字；超长按句子边界截断，四段式标题与 Markdown 列表一律剥离。
- 迁移前的旧草稿统一标 `mode='legacy'`，默认不直接发送，前端提示「旧版长草稿，建议重新生成」。

### 2.5 发送通道

`sendDraft` 依次校验：

1. 人工确认（`confirm`）；
2. 目标会话与事项必须一致（不一致返回 `TARGET_MISMATCH`）；
3. 前端草稿版本（`basedOnVersion` → `STALE_DRAFT`）；
4. 事项版本（`based_on_version` → `STALE_TODO`，需显式 `acceptStale` 才能继续）；
5. 正文长度与 legacy 模式（`TOO_LONG`，需显式 `forceLong`）；
6. 幂等键 = 草稿 id + 草稿版本。

发送成功：草稿置 `sent`、事项进入 `waiting`、写 `todo_events.replied`。
结果未知（抛异常/网络中断）单独提示，要求先核查客户端与审计，禁止直接重试。

### 2.6 数据库

`SCHEMA_VERSION = 3`，迁移前自动备份到 `<数据目录>/backup/panel-v<旧版本>-<时间>.db`（保留最近 6 份），备份失败则中止升级。

新增/变更：

- 表：`message_analysis`、`todo_messages`、`todo_events`；
- `messages`：`mentioned_ids`、`mentioned_all`、`refer_user_id`、`synced_at`；
- `todos`：`topic_key`、`responsibility`、`first_source_at`、`last_activity_at`、`needs_action_since`、`snoozed_until`、`expired_at`、`analysis_status`、`version`、`merged_into`、`notification_status`、`last_message_uid`、`anchor_message_uid`、`request_index`、`is_pinned`；
- `drafts`：`reply_text`、`internal_summary`、`evidence_json`、`missing_json`、`based_on_version`、`version`、`mode`；
- 索引：`message_analysis` 主键、`todo_messages(todo_id,message_uid)` 唯一、活跃主题部分唯一索引 `uq_todo_active_topic`。

旧状态映射：`new/in_progress/follow_up → open`、`replied → waiting`；旧卡 `topic_key = legacy-<id>` 保证唯一；旧 `source_msg_uids` 回填到 `todo_messages`，并补一条 `created` 事件。

### 2.7 旧数据迁移

`scripts/migrate-items.mjs`：

```bash
node scripts/migrate-items.mjs            # 预览（默认不写库）
node scripts/migrate-items.mjs --apply    # 执行
node scripts/migrate-items.mjs --json     # 机器可读预览
```

- 只做「共享同一来源消息」的保守连通合并；
- 主卡选择：标题信息量最大 → 最早进入待处理 → 最高优先级；继承最新活动时间、最早 `needs_action_since`、最长摘要与全部消息关系；
- 其余卡标 `merged` + `merged_into`，Case 重定向到主卡，写 `merged / merged.into` 事件，不物理删除；
- 超过时效的卡转 `expired`，不写抑制。

### 2.8 历史卡清理规则

旧引擎把「会话最近 12 条」都记成了来源消息，导致一张卡挂着十几条消息，也导致噪声卡（寒暄、通知、对话片段）混在主队列里。迁移时一并处理：

- **来源关系规范化**：每张 legacy 卡只把最后一条消息标为 `source`，其余降级为 `context`；时间线仍然完整，但不再被当成"多条消息共用一张卡"的证据。卡片上的消息数只统计 `source/supplement/reply`，不再显示 12 条上下文。
- **噪声归档**：纯媒体（`[图片]`/`[文件]`）、寒暄回应（"好的谢谢"、"你真拼命"、"能正常获取了"）、分隔线包裹的系统通知，统一转 `expired`，不写抑制，可在「已过期」里恢复。
- **责任标签按会话类型（已废弃）**：迁移时私聊曾显示「私聊待回」、群里显示「@我」；2026-12-01 补充后不再展示责任推断标签，分类统一为私聊/群组筛选。

真实库执行结果：104 张活跃卡 → 12 组、合并 82 张、归档 3 张噪声卡，最终 **13 张待处理 + 6 张等待**；孤立 Case 2 个（历史遗留，指向已不存在的待办）。与设计估算（约 90 → 约 20 组）一致。

### 2.9 官方模型路由（2026-12-01 补充）

- `LlmHelper` 不再无条件跟随 `agentDefaultModel`；插件配置固定 `llmProvider: deepseek-account`、`llmModel: deepseek-flash`，对应官方平台账号（issuer `https://platform.deepseek.com`），不会落到 commandcode 套餐。
- 设置页「运行与连接」显示实际 provider/model 和「插件固定」状态，状态接口同步返回，便于确认没有走错路由。
- 如需切回跟随 DSH 默认模型，把两个配置项置空；任务清单的无推理档和 16000 输出预算不随 provider 改变。

### 2.10 分类、快捷忽略与任务来源（2026-12-01 补充）

| 用户反馈 | 调整 | 位置 |
|---|---|---|
| 私聊带回的状态没有作用，判断逻辑也不对 | 删除卡片上的「私聊待回 / @我 / 可能相关」展示，分类只读真实会话类型；队列增加「全部 / 私聊 / 群组」筛选 | `client.js` `ItemQueue` / `useWorkbench`；`src/engine/todo.js` `list` |
| 列表上要能直接忽略 | 卡片右侧常驻「忽略」，只忽略当前事项，不屏蔽会话；队列内保留可撤销提示，撤销会恢复事项并清理规则 | `client.js` `dismissItem` / `undoDismissal`；`src/engine/todo.js` `restore` / `deleteSuppression` |
| 任务表格要能看来源 | 任务表增加「来源」列；任务生成提示词、标题、内容和条数保持原逻辑，生成后按文本证据独立归因并反查联系人/群名；Excel/CSV/Markdown 同步带来源 | `src/engine/report.js`；`client.js` `ReportPage` |

补充语义：

- `scope='todo'` 只匹配当前 `todoId`；消息入队不传 todoId，因此不会拦截该会话以后的新事项。
- 「忽略整个会话」仍使用确认弹窗并显式传 `scope='conversation'`，与快捷忽略分开。
- 忽略规则页对单事项记录显示「事项标题 · 会话名」，不再直接显示 UUID；从规则页撤销会恢复对应事项。
- 来源只做展示，不反向影响任务归纳；多会话任务证据不足时显示「来源待核对」，不把当天所有会话都算作来源。
- 任务清单生成显式使用无推理档、16000 输出预算；模型失败或返回空任务时直接报错且不写库，不再用「某人沟通处理」按会话兜底。

### 2.11 事项历史上下文完整性（2026-12-01 补充）

- 事项决策上下文从“前 5 条”扩到“前 12 条 + 后 3 条”，让页面地址、报错原文不至于被后续消息挤出窗口。
- `createTodo` / `mergeTodo` 会把触发消息之前的同会话记录以 `context` 关系挂到 `todo_messages`，详情时间线和草稿都能读取；`context` 不计入来源消息数，也不会覆盖已有的 `source/supplement/reply` 关系。
- 插件启动时调用幂等的 `backfillContext()`，为缺少上下文的旧活跃事项补最近 12 条前文；可以安全重复执行。
- `TodoEngine.open` 与 `CaseRunner.todoMessages` 改为取“最近 60/30 条”后再按时间升序，避免早期消息占满上限把最新页面地址截掉；“最近关键消息”优先展示有文字内容的消息，纯图片/文件不再挤掉 URL。
- 草稿待确认项改为按真实缺失判断：已有 URL/菜单路径时不再追问页面地址；只有消息提到报错但没有报错原文时才追问报错。
- 同一事项复用已有 Case 时，重新装配 `context.messages` 和项目信息，避免旧 Case 继续使用“只有最后一条消息”的旧上下文。

## 3. 验证

三个脚本都是自包含的（临时库 + mock 模型 / mock 客户端），不接触真实数据：

```bash
node scripts/selftest-items.mjs   # 聚合、免打扰矩阵、时效、状态机、分类与快捷忽略
node scripts/selftest-flow.mjs    # API 全链路、版本保护、发送语义
node scripts/selftest-report.mjs  # 任务清单来源归因与 Excel/CSV/Markdown 导出
node scripts/migrate-items.mjs    # 迁移预览（--apply 才写库）
```

覆盖的关键断言：

- 同一消息重复扫描不新增卡；同群 5 条补充消息只留 1 张卡、时间线 5 条有序记录；
- 同群两个独立请求可并存 2 张卡；一条消息不会被两张活跃卡同时引用；
- 免打扰群 @我建卡并标「免打扰」，普通求助只进关注摘要；
- 只有「接口/500」而没有请求上下文时不建卡；
- 迟到 8 天的消息只记过期；7 天无活动自动过期且可恢复、不写抑制；
- 面板发送后事项进入 `waiting`，对方回复唤醒同一事项；
- 旧草稿版本、事项版本变化时拒绝发送，显式确认后才允许；
- 超长正文要求二次确认，四段式标题不会进入 IM 正文；
- 任务清单生成提示词不包含来源字段，任务标题和内容保持模型原生成结果；来源归因不影响任务条数。

前端另做了渲染冒烟（stub React hooks）：Panel 空数据、完整事项（含草稿/证据/回执）、队列、关注摘要均可渲染，无未定义引用。

本轮补充验证（2026-12-01）：

```bash
node --check client.js
node --check src/engine/todo.js
node --check src/engine/report.js
node --check src/engine/rules.js
node scripts/selftest-items.mjs   # 53 项通过（含历史上下文与旧卡补齐）
node scripts/selftest-flow.mjs    # 28 项通过（含草稿历史页面地址与旧 Case 刷新）
node scripts/selftest-report.mjs  # 21 项通过（生成逻辑隔离、参数、失败策略、来源归因与导出）
node scripts/selftest-llm.mjs     # 9 项通过（官方 provider 固定路由）
```

真实模型探测：用 2026-11-27 的真实消息按同版提示词、无推理档和 16000 输出预算调用 `deepseek-flash`，成功返回 5 条业务任务（如「处理上海交易推送异常」「处理代理端按钮显示异常」），不再触发按人汇总。

尚未完成：Host 侧进程未重启，真实面板里的新筛选、卡片按钮和来源列需要在下次刷新/重载后目视走查；本轮没有向任何真实联系人或群发送消息。

## 4. 上线步骤

1. 退出面板，重启 Harness（Host 代码与数据库迁移在启动时执行；首次启动会自动备份）。
2. 打开面板 → 设置里确认客户端连接正常。
3. 先预览迁移：`node scripts/migrate-items.mjs`，确认合并组数与保留数；再 `--apply`。
4. 工作页选「事项」：点「分析新消息」跑一轮增量队列。
5. 抽 3–5 条真实事项走一遍「办理 → 发送」，确认目标会话、字数与回执。

回滚：

- 数据：用 `<数据目录>/backup/panel-v2-*.db` 覆盖 `panel.db`（先停 Harness）；
- 代码：`git revert` 本轮提交。

## 5. 已知边界

- 旧版组件（`useCaseData`、`CaseWorkspace`、`DraftPane` 等）仍留在 `client.js` 内但不再挂载，后续可整体清理。
- 自动追问（白名单 + 固定模板 + 频控）后端保留，但面板入口已随三级办理页一并移除，目前只在 API 层可用。
- 置顶（`is_pinned`）与截止时间（`due_at`）字段已参与排序与过期判断，但面板暂未提供设置入口。
- `message_analysis` 只覆盖最近 96 小时内新入库的消息；更早的历史不会回补分析，符合「不让历史积压重新制造待办」的设计。
