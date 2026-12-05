# epoint-chat-panel · 项目记忆

DSH 插件：把「翻聊天记录」变成「自动整理 + 自动待办 + 一键办理」。Host 侧 Node，Client 侧浏览器 React，数据来自本机 EpointMsg 客户端的内置 MCP（`127.0.0.1:9527`）。

需求原文：`C:\Users\89516\dsh-workspace\epoint_msg\out\智能面板需求文档.md`
详细交接：[docs/HANDOVER.md](docs/HANDOVER.md)　验收记录：[docs/VERIFY.md](docs/VERIFY.md)

## 常用命令

```bash
# 插件重载（改了 Host 代码后；Client 代码改完刷新页面即可）
#   plugin_manager set_plugin target=include:epoint-chat-panel enabled=false → true

# 看插件日志（Host 侧唯一可靠诊断来源）
tail -40 ~/.dsh/epoint-chat-panel/plugin.log

# 客户端发送补丁
node scripts/patch-mcp/status.js          # 状态（含「可升级」提示）
node scripts/patch-mcp/apply.js --dry-run # 只生成并校验，不动客户端
node scripts/patch-mcp/apply.js           # 打补丁（需先退出客户端，--force 可自动结束）
node scripts/patch-mcp/revert.js          # 回滚

# 数据库
#   ~/.dsh/epoint-chat-panel/panel.db（SQLite，node:sqlite，无需原生模块）

# 自检（临时库 + mock 模型/客户端，不碰真实数据）
node scripts/selftest-items.mjs   # 聚合 / 免打扰矩阵 / 时效 / 状态机
node scripts/selftest-flow.mjs    # API 全链路 / 版本保护 / 发送语义
node scripts/selftest-report.mjs  # 任务生成隔离 / 来源归因 / 导出
node scripts/selftest-llm.mjs     # 官方 deepseek-account 固定路由
node scripts/selftest-immediate.mjs # 手动「分析新消息」的立即分析语义
node scripts/selftest-config.mjs    # 配置白名单 / 校验 / 持久化往返
node scripts/selftest-project-people.mjs # 人员→项目归属 / 私聊群聊判定 / 办理定位 / codeSearch 接口
node scripts/selftest-member-config.mjs  # 设置页人员配置：绑定读写 / 去重 / 回填 / 审计
node scripts/selftest-investigation.mjs # 排查闭环：状态机 / 自动追问 / 续轮 / 停轮 / 发送语义
node scripts/selftest-autoresolve.mjs   # 解决复核：置信度门槛 / 疑似标记 / 排查联动收尾
node scripts/selftest-p2.mjs            # P2：结论导出 / 疑似已解决清除 / 时间线数据

# 旧待办保守合并（先预览，确认后再 --apply；默认不写库）
node scripts/migrate-items.mjs
node scripts/migrate-items.mjs --apply
```

## 关键约束（踩过的坑）

1. **Host 注册必须等服务就绪**：重启 Harness 时插件可能先于 `webServer` / `tools` 激活，`ctx.get()` 会拿到 undefined。已用 `registerWhenReady()` 轮询重试（每 500ms，最多 30s）。新增服务依赖照此办理。
2. **面板底色用 `--dsw-alias-bg-layer-1`**：装壁纸插件时 `--dsw-alias-bg-base` 在 body 上被置为 `transparent`，用它会透出壁纸。
3. **Client 不能用 JSX**，也不能 `require('@deepseek-ai/dsh-client-ui-*')`；React 从 `require('react')` 取。手写 `h()`。
4. **面板是 main 槽位的整页**，不是浮层：注册 `{ name:'main', key:'epoint-chat-panel' }`，用 `ctx.get('layout').selectPanel(key)` 切换，`null` 返回对话。
5. **LLM 要压低推理档**：默认模型 reasoningEffort=max 会把 token 全用在推理上导致正文为空。`LlmHelper` 默认传 `low` 并在报错时回退不传。任务清单属于长输出，必须显式 `reasoningEffort:'none'`、`maxTokens:16000`；模型失败要直接报错且不写库，禁止退回“按会话/按人汇总”的假任务。插件模型路由固定在官方 `deepseek-account / deepseek-flash`，不跟随 DSH 默认的第三方套餐；改模型只改 `llmProvider` / `llmModel`，不要恢复成读默认选择。
6. **改 asar 的补丁**：客户端运行时 `rename/unlink` 会 EBUSY（共享读锁），`apply.js` 已内置「原子 rename → 原地覆写」兜底；写回前会做结构校验（文件数/区间/完整性/标记）。
7. **改 client.js 时的换行**：文件是 CRLF，脚本里按 `\n` 写的锚点必须先规范化，否则全部匹配失败。
8. **不要用 `String.replace` 配模糊锚点**改大文件：`return {` 这类片段会命中错误位置把代码截断。用长锚点或按函数边界切。
9. **面板信息架构（2026-12-01 重设计）**：一级导航只有「工作 / 任务清单 / 审计 / 设置」；工作内只有「事项 / 消息」两个视图，事项视图是「左侧队列 + 右侧原位办理」两层，状态页签为待处理/等待/稍后/关注。所有 UI 组件都在 `client.js`，状态由 `useWorkbench`（事项队列、详情、草稿、发送回执）和 `useWorkData`（消息筛选、摘要、导出）集中持有，页面切走不卸载以保留状态。实施记录见 `docs/plans/2026-12-01-todo-workbench-redesign-实施记录.md`。
10. **壁纸模式下品牌色可能等于白色**：`--dsw-alias-brand-primary` 在壁纸/自定义主题下会被主题覆盖成接近底色的颜色，实心品牌主按钮会变成「白底白字」。`client.js` 的 `useThemeGuard` 会实测底色透明度与「品牌色 vs 白字」对比度，不足时给根节点加 `epcp-brand-low`，主按钮改成描边款并同步徽标/选中态配色；改按钮配色时不要绕过这个守卫。
11. **事项引擎管生成，TodoEngine 只管查询与状态机**：新消息先登记 `message_analysis(pending)`，规则定责后只有需要入队的才问模型；每条消息只有一次自动分析终态，重复扫描不会重复建卡。改生成逻辑改 `src/engine/item-engine.js`，不要再往 `todo.js` 里加扫描。
12. **数据库 v3 迁移会先备份**：首次启动自动把旧库复制到 `<数据目录>/backup/panel-v<旧版本>-*.db`（保留 6 份），备份失败直接中止升级。改 schema 必须追加 MIGRATIONS 版本，不要改历史版本的 `version`。
13. **工作页只有两层**：左侧事项队列 + 右侧原位办理，没有 Case 页签。`Session` 的 `WorkPage` 只渲染「事项 / 消息」两个视图，办理、草稿、发送都在 `ItemDetail` 内完成。旧组件（`useCaseData`/`CaseWorkspace` 等）仍在文件里但不再挂载。
14. **发送必须带版本**：`sendDraft` 依次校验目标会话、`basedOnVersion`（`STALE_DRAFT`）、事项版本（`STALE_TODO`）、正文长度（`TOO_LONG`，legacy 也拦截），幂等键是草稿 id + 草稿版本。不要绕过这些校验直接调 `deliver`。
15. **左侧栏入口用 `sidebar.panellist`**：全局面板行注册 `{ name:'sidebar.panellist', id, order, label }` + 图标组件，行按钮、标签、选中态与固定/取消固定由外壳托管；`sidebar.panellist.actions` 只是「更多」菜单的内容槽，注册进去的入口永远进不了左侧栏列表。
16. **事项必须保留历史上下文**：建卡/合并时把触发消息之前最多 12 条同会话记录以 `context` 关系挂到事项，`context` 不计入来源消息数；插件启动时对缺少上下文的旧卡幂等补齐。详情和草稿都取“最近 N 条”而不是最早 N 条；关键消息过滤纯图片/文件。草稿待确认项要按真实缺失判断，已有 URL/菜单时禁止再追问页面地址；复用已有 Case 时必须重新装配 `context.messages`，不能沿用旧缓存。
17. **分类、快捷忽略与任务来源（2026-12-01 补充）**：事项分类只按 `conversations.conversation_type`（1 私聊 / 3 群组），不要再用 responsibility 推导「私聊待回」；列表快捷忽略固定 `scope='todo'`，只关闭当前卡、不抑制会话，撤销会清理该规则；「忽略整个会话」必须走原确认弹窗。任务清单的标题、内容和条数必须保持原生成逻辑，来源在生成完成后按任务文本与当天消息独立归因，不得把来源字段塞进生成提示词或反向影响任务归纳；旧报告没有可靠来源时显示「来源待核对（旧版清单）」。
18. **发送后本机界面回显（2026-12-01）**：客户端 `preload.js` 开头是 `const window = global`，preload 里的 `window` 不是页面 window，看不到页面业务层的 `window.RongIM`；因此补丁必须在发送成功后用 `webFrame.executeJavaScript(code)` 在页面上下文回显：`Message.get({...position:2})` 按正文回查该会话最新一条我方消息 → `Message._push(msg)` → `Conversation.observerList.notify(null, null, msg)`。直接在 preload 里写 `window.RongIM.dataModel.Message` 会静默失效（SDK 的 onSuccess 也不回传 messageId）。只写内存缓存、不写 SDK 本地库，避免重启后与服务端消息重复；`epointmessage`（文件助手）等系统会话的聊天窗不响应此通知，普通私聊/群聊正常。

19. **手动「分析新消息」走 immediate**：面板按钮调用 `scanTodos({ immediate: true })`，只放开「私聊静默等待（next_retry_at）」这一道闸门；历史时效、失败退避（waiting_retry）、已定性终态（attention/no_action 等）一律不变，定时器仍用 `scan({})`。改这块看 `src/engine/item-engine.js` 的 analyze/pickQueue/prepare，回归跑 `scripts/selftest-immediate.mjs`。
20. **配置项走白名单**：可编辑项只在 `src/config.js` 的 `CONFIG_FIELDS` 里声明，面板保存写入 `settings.runtimeConfig`，启动时由 `applyConfigPatch` 覆盖默认值；`getSettings` 回 `fields/values/paths`，`updateConfig` 只认白名单。模型路由每次调用都读 config（`LlmHelper.route()`），同步/分析定时器每轮重读间隔，所以大部分改动保存即生效；`dataDir`/`dbPath` 涉及已打开的库，必须重载插件。新增配置项要同时改 `CONFIG_FIELDS` 与设置页分组，不要在业务代码里直接读 `process.env`。模型下拉的数据来自 `llmCatalog`（内部调 `ctx.llm.listProviders()/listModels()/resolveModelInfo()`），不要在插件里硬编码 provider/model 列表。

21. **任务清单正文按工作日报口径（2026-12-03）**：`REPORT_SYSTEM` 要求以工作事项为主语客观陈述做了什么、怎么处理、结果如何，**禁止**「某某反馈 / 我回复 / 对方称 / 让其再试 / 跟我说」这类对话式复盘，也禁止出现人称与同事姓名。配套改动：送进模型的素材已剥离对方姓名（私聊 `conv` 固定为「私聊」、上下文只标 `who: 我/他人`）；`mergeToRange` 只做上限截断，不再把条数不足的几条拼成一条（历史上会把标题缝进正文，是脏数据主因）。命中 `DIALOGIC` 只写 warn 日志、**不改写模型输出**（后处理替换会破坏语义）。回归跑 `scripts/selftest-report.mjs`。

22. **项目归属先看人员，再看文本（2026-12-03）**：项目的 `members`（姓名/别名/userId）是配置事实，判定顺序固定为「私聊对方 → 群消息发送者 → 群内发过言的成员 → 文本关键词(aliases/keywords) → 模型」。人员命中时 `projectSource='member'`，模型给的项目必须被忽略（`item-engine` 的 `createTodo`/`mergeTodo` 都会锁死），改这块不要在业务里再各写一套判断。群成员靠 `messages` 的 `sender_id` 反推（客户端没有群成员接口），会话级结果有 60 秒缓存（`memberCache`）。设置页「人员与项目」卡片读写的就是 `projects[].members` 这一份数据，走 `getSettings.memberBindings` / `saveMemberBindings` op（整份列表提交，Host 归组、去重、校验并触发存量回填），不要为它再单独存一张表或另开配置项，否则两处会不一致。办理侧统一用 `CaseRunner.resolveProjectFor()`，代码检索走 `codeSearch` op（面板「项目代码排查」）。改 schema 同理追加迁移版本（v4 增加 `todos.project_source/project_member`）。

23. **排查闭环与解决复核（2026-12-03）**：事项办理从"一次性草稿"升级为多轮排查状态机（`src/case/investigator.js`，cases 表 `invest_status`：investigating / pending_send / awaiting_reply / concluded / stopped）。结论只落 `cases.conclusion_json` + kind='conclusion' 草稿，**永不自动发送**；自动外发的只有 ≤80 字追问，且仅私聊 + `investFollowupSendMode=auto` + 无敏感词，群聊一律停在面板等人工；轮次达 `investMaxRounds` 停轮转人工。对方回复经 `ItemEngine.mergeTodo` 钩子 → `scheduleReplyCheck` 防抖（`investReplyDebounceSec` 默认 45s）后自动续轮；`markDraftSent` 在排查活跃状态**不把事项置 waiting**（保持主队列可见，这是"发送后事项消失"痛点的修复）。解决复核 `reviewResolution`：私聊门槛 `autoResolveConfidence`（群聊 +0.1），达标自动 done（不物理删除、可 restore），不达标写 `suspected_resolved_at` 标"疑似已解决"；我方消息不算解决证据。investigator 以属性注入 `items.investigator`（避免装配顺序耦合），卸载时 `dispose()` 清防抖定时器。schema v5：cases 排查字段 + investigation_turns + todos 复核字段。**P1（2026-12-05）**：`rules.js` 的 `isResolutionSignal()` 做解决信号预筛（排除否定、>40 字或夹带新问句不算），`item-engine.prepare()` 命中且会话有活跃事项时强制入队判定 resolved；`investigator.reviewResolutions()` 批量复核只处理"会话有新消息"的事项（`hasNewMessageSince` 幂等），定时 `resolveCheckIntervalSec`（默认 1800s）+ 面板「检查已解决」按钮；`checkAwaitingTimeout()` 对超 `investAwaitTimeoutHours`（默认 24h）的等待只写 `invest.timeout` 事件提醒、不关闭事项不重发，靠 `settings[key='investTimeout:<caseId>']` 保证只提醒一次。**P2（2026-12-05）**：结论导出走 `ReportEngine.conclusionsOf/exportConclusions`，**只读 `cases.conclusion_json`、不改任务清单生成逻辑**（任务生成口径是 2026-12-03 定死的，见第 21 条）；疑似已解决提示条走 `clearSuspected`（清标记 + 刷 `last_resolved_check_at`，否则下一轮复核立刻标回）；时间线动效必须带 `prefers-reduced-motion` 降级。回归跑 selftest-investigation / selftest-autoresolve / selftest-p2。

## 目录

```
index.js        Host：装配服务、HTTP 路由(/epoint-chat-panel/api)、定时器、4 个 agent 工具
client.js       面板 UI：main 整页 + 左侧栏全局面板行入口
src/bridge/     MCP 客户端、令牌解密（内存中，不落盘）
src/store/      SQLite 迁移与连接
src/sync/       增量/续拉同步 + 姓名补全
src/engine/     消息整理、事项引擎(item-engine)、人员→项目归属(project-people)、待办查询、任务清单、规则、LLM 封装
src/case/       办理工作台（短回复草稿）、排查闭环（investigator 状态机）、代码检索
src/send/       发送、模板、限流、审计
src/api/        面板 op 分发
scripts/patch-mcp/  客户端 asar 补丁工具
scripts/selftest-*.mjs  自检夹具（临时库 + mock）
scripts/migrate-items.mjs  旧待办保守合并（预览 / --apply）
```

## 数据流

```
EpointMsg MCP(9527) → syncer → SQLite(messages) → ItemEngine(增量队列+责任分级)
                                                        ↓ 事务写
                                   todos / todo_messages / todo_events / message_analysis
                                                        ↓
                                    digest / todo查询 / report / CaseRunner(短回复)
                                                        ↓ HTTP API → 面板（队列 + 原位办理）
                                              ↓
                                ctx.llm（事项决策/任务清单/草稿，会把相关消息原文发给模型）
```
