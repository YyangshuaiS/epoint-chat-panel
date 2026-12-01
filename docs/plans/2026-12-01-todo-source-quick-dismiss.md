# 事项分类、快捷忽略与任务来源 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在不改变事项生成与发送安全策略的前提下，让队列按私聊/群组筛选、支持仅当前事项的快捷忽略与撤销，并在任务清单及导出中展示真实会话来源。

**Architecture:** 分类只读取 conversations.conversation_type，不再把 responsibility 映射成“私聊待回”。快捷忽略沿用现有 dismissed 状态与 scope=todo 规则，但修正事项级规则匹配并在恢复时清理规则；高级“忽略整个会话”仍保留在确认弹窗。任务清单的生成提示词、任务标题、内容和条数保持原逻辑；来源只在生成完成后，按任务文本与当天消息的文本证据独立归因，再反查会话展示，不新增数据库结构。

**Tech Stack:** Node.js 22、node:sqlite、浏览器 React（client.js 手写 h()，无 JSX）、现有 selftest 脚本。

> 状态：已实施；`selftest-items`、`selftest-flow`、`selftest-report` 全部通过，待刷新真实面板走查。

---

## 方案取舍

- **采用：状态与分类分离。** 保留待处理/等待/稍后等工作状态，新增全部/私聊/群组筛选；卡片与详情只显示会话类型。相比仅替换标签文字，可真正分类查看；相比把私聊/群组做成一级页面，不破坏现有工作流。
- **采用：当前事项快捷忽略＋撤销。** 一键只忽略当前事项，不屏蔽会话；撤销恢复事项并删除对应单事项规则。高级会话级抑制继续要求弹窗确认。
- **采用：生成后独立溯源。** 不向生成模型索要来源，也不让来源影响任务归纳；任务生成结束后再按标题/内容与当天消息匹配，反查联系人或群名。证据不足时显示“来源待核对”，不把当天所有会话冒充为任务来源。

### Task 1: 用失败测试固定后端语义

**Files:**
- Modify: `scripts/selftest-items.mjs`
- Create: `scripts/selftest-report.mjs`

**Step 1:** 在事项自检中新增独立群会话，验证 scope=todo 忽略后同群新请求仍能建卡，restore 后事项为 open 且单事项规则被删除；验证 list({conversationType}) 只返回对应类型。

**Step 2:** 新建任务清单自检，使用临时库、两个会话和 mock LLM。确认生成提示词不包含来源字段，模型返回的任务标题/内容原样保留；断言生成后的 sources、sourceLabel 正确，模型额外返回的来源字段不参与归因，Excel/CSV 包含“来源”列。

**Step 3:** 运行 `node scripts/selftest-items.mjs` 与 `node scripts/selftest-report.mjs`，确认新增断言在旧实现上失败，原有断言保持通过。

### Task 2: 修正分类查询与事项级忽略/恢复

**Files:**
- Modify: `src/engine/todo.js`
- Modify: `src/engine/rules.js`

**Step 1:** list 增加 conversationType=1/3 过滤，其他排序、状态与关键词逻辑不变。

**Step 2:** matchSuppression 的 scope=todo 只匹配 todoId，不再错误比较 conversationId；消息入队不传 todoId，因此单事项忽略不会抑制该会话的新事项。

**Step 3:** dismiss 保持显式 scope；restore 删除当前事项的 scope=todo 规则。deleteSuppression 删除单事项规则时同步恢复对应的 dismissed 事项，保证“忽略规则”页面也能恢复。

**Step 4:** 重跑事项自检，确认快捷忽略、撤销、分类筛选和原状态机全部通过。

### Task 3: 为任务清单增加独立来源展示

**Files:**
- Modify: `src/engine/report.js`
- Test: `scripts/selftest-report.mjs`

**Step 1:** REPORT_SYSTEM 和生成 payload 保持原样，不加入 sourceMessageUids、uid 等来源字段；任务标题、内容与条数继续由原生成逻辑决定。

**Step 2:** 生成完成后单独做来源归因：用标题（高权重）和内容与当天消息做词项匹配，过滤通用连接词，证据不足则保留空来源并显示“来源待核对”。单会话可确定性回填；fallbackItems 按各自会话绑定 UID，mergeToRange 合并任务时合并去重来源。

**Step 3:** generate 保存逐任务来源；get 将 source_msg_uids 反查为唯一的 sources=[{conversationId,conversationType,title,label}] 与 sourceLabel，items 和 days 共用同一装饰结果。

**Step 4:** Excel/CSV 增加“来源”列，Markdown 每项追加来源，JSON 自然携带 sources/sourceLabel。

**Step 5:** 任务生成显式使用 `reasoningEffort:'none'` 和 `maxTokens:16000`；模型失败或返回空任务时直接报错、不写库，禁止按会话/按人兜底。

**Step 6:** 重跑任务清单自检，确认页面数据与三种导出一致。

### Task 4.1: 固定官方 DeepSeek 路由

**Step 1:** `LlmHelper` 增加 `provider/model` 固定配置，优先于 `agentDefaultModel`；`index.js` 从插件配置传入。

**Step 2:** 默认配置和 `cordis.patch.yml` 固定 `deepseek-account / deepseek-flash`；设置页显示实际路由与「插件固定」状态。

**Step 3:** 增加 `scripts/selftest-llm.mjs`，验证即使 DSH 默认是 commandcode，调用仍走官方 provider。

### Task 4.2: 保留事项历史上下文

**Step 1:** 事项上下文扩为前 12 条 + 后 3 条；建卡和合并时把锚点之前的同会话消息以 `context` 关系挂入事项，不覆盖已有来源/补充关系。

**Step 2:** 增加幂等 `backfillContext()`，插件启动时为缺少上下文的旧活跃事项补最近 12 条。

**Step 3:** 详情和草稿改取最近 N 条；关键消息过滤纯图片/文件；已有页面 URL/菜单时，草稿待确认不再追问页面地址。

**Step 4:** 复用已有 Case 时重新装配 `context.messages`，避免旧 Case 继续用过期上下文；旧卡启动时幂等补齐。

### Task 4: 重设计队列与任务表格

**Files:**
- Modify: `client.js`

**Step 1:** useWorkbench 增加 sourceType=all/1/3 并随 loadList 传递；ItemQueue 增加全部/私聊/群组分段筛选，使用 aria-pressed、清晰焦点与键盘支持。

**Step 2:** conversationKindLabel 仅按 conversationType 返回“私聊”或“群组”。卡片不再显示私聊待回/@我/可能相关；保留项目、工作状态、免打扰、等待时长和有更新。详情同步使用同一类型标签。

**Step 3:** 卡片改为“选择区域＋右侧忽略按钮”，忽略按钮阻止冒泡、防重复点击。调用 scope=todo、days=0、reason=列表快捷忽略；成功后从当前队列消失，并显示带“撤销”的队列内反馈。撤销调用 restoreTodo，刷新列表、计数与详情；失败持续显示错误。

**Step 4:** 详情的普通“忽略”与快捷忽略保持同一语义；原弹窗显式用于“忽略整个会话…”，避免高级操作被误触。

**Step 5:** 任务表格在任务名称后新增“来源”，主行显示 sourceLabel，多个来源可用 title 查看完整列表；编辑行 colSpan 从 5 改为 6，窄屏仍由 tableWrap 横向滚动。

**Step 6:** 每阶段执行 `node --check client.js`，不改变主题守卫、发送版本校验与页面导航结构。

### Task 5: 回归与真实面板走查

**Files:**
- Modify: `docs/plans/2026-12-01-todo-workbench-redesign-实施记录.md`
- Modify: `CLAUDE.md`（仅补充本轮长期约束）

**Step 1:** 执行 `node --check client.js`、`node --check src/engine/todo.js`、`node --check src/engine/report.js`、`node scripts/selftest-items.mjs`、`node scripts/selftest-flow.mjs`、`node scripts/selftest-report.mjs`，全部退出码为 0。

**Step 2:** 检查 git diff，确认不覆盖此前未提交的事项工作台重构，不修改发送与同步策略。

**Step 3:** Host 改动生效后，在现有 GUI 刷新面板，走查私聊/群组筛选、列表忽略/撤销、详情标签和任务来源列；不得向真实联系人或群发送测试消息。

**Step 4:** 记录验证结果与任何未能在真实环境完成的项目。
