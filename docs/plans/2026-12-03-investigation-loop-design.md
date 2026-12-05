# 事项排查闭环（Investigation Loop）设计方案 · 2026-12-03

## 0. 背景与根因

用户反馈：事项生成回复并点击发送后，"这条消息事项记录就没有了"；期望发送后仍能抓取对方回复、自动继续排查、最终在面板里给出结论而不是直接发出去。

代码层面的根因（已核对源码）：

1. **发送即跳状态**：`markDraftSent()`（src/case/runner.js:392）把事项置为 `waiting`、`needs_action_since=0`，事项从「待处理」页签跳到「等待」页签，用户感知为"消失"。
2. **链路断点**：对方回复后 `ItemEngine.mergeTodo()`（src/engine/item-engine.js:653）确实会把 waiting 事项拉回 `open` 并挂 `supplement` 消息、version+1，但**没有任何机制自动重新排查**——必须再手动点一次「办理并生成回复」，且旧草稿会因 `STALE_TODO` 被拦。
3. **概念缺失**：现在 CaseRunner 生成的是"回复草稿"（replyText + internalSummary/missing 藏在草稿里），没有"排查结论"这个一等产物；发送后面板不再呈现任何分析结果。
4. **一次成型**：`analyzeTodo` 一次调用就要决定"发答复还是追问"，没有"排查 → 判定 → 分支 → 循环"的多轮结构。

## 1. 新概念模型：排查会话（Investigation）

把"一次性草稿生成"升级为挂在事项上的**多轮排查状态机**：

```
idle ──[开始排查]──▶ investigating ──[信息不足]──▶ awaiting_reply ──[对方回复]──▶ investigating(轮次+1)
                         │                                                        │
                         └──[信息足够]──▶ concluded ◀────────────────────────────┘
                                              │
                                    [人工确认发送结论 / 完成事项]──▶ done
```

- **轮次（Turn）**：一轮排查 = 装配上下文 → 代码检索 → LLM 判定。产物二选一：
  - `verdict=concluded` → **结论（Conclusion）**：问题定位 / 原因 / 解决方案 / 证据（文件:行号）/ 置信度 / 建议回复文本。**只落在面板，永不自动发送。**
  - `verdict=need_info` → **追问（Followup）**：≤80 字的短问题，自动发送（带安全闸门），进入 `awaiting_reply`。
- **回复抓取**：复用现有 syncer 增量同步 + ItemEngine 合并。`mergeTodo` 挂上 `supplement` 消息时，若该事项的排查处于 `awaiting_reply`，防抖后自动触发下一轮。
- **可见性**：排查中 / 等待回复 / 已有结论的事项**始终留在主队列**，带状态徽标，不再"消失"。

## 2. 数据模型（schema v5 迁移，追加 MIGRATIONS 版本）

```sql
-- cases 表扩展（Case 升级为排查会话的载体）
ALTER TABLE cases ADD COLUMN invest_status TEXT DEFAULT 'idle';   -- idle/investigating/awaiting_reply/concluded/stopped
ALTER TABLE cases ADD COLUMN round INTEGER DEFAULT 0;
ALTER TABLE cases ADD COLUMN conclusion_json TEXT DEFAULT '';
ALTER TABLE cases ADD COLUMN awaiting_since INTEGER DEFAULT 0;    -- 追问发出时间，用于超时提醒
ALTER TABLE cases ADD COLUMN last_reply_at INTEGER DEFAULT 0;     -- 最近一次对方回复时间

-- 排查轮次记录
CREATE TABLE investigation_turns (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  verdict TEXT NOT NULL,            -- concluded / need_info / error
  input_version INTEGER,            -- 基于的 todo.version
  evidence_json TEXT DEFAULT '[]',
  missing_json TEXT DEFAULT '[]',
  followup_draft_id TEXT DEFAULT '', -- 追问对应的 drafts.id
  sent_uid TEXT DEFAULT '',
  created_at INTEGER
);

-- todos 表扩展（解决复核，见第 9 节）
ALTER TABLE todos ADD COLUMN last_resolved_check_at INTEGER DEFAULT 0; -- 上次解决复核时间（幂等，无新消息跳过）
ALTER TABLE todos ADD COLUMN suspected_resolved_at INTEGER DEFAULT 0;   -- 疑似已解决标记时间
```

- 结论的"建议回复文本"仍存 drafts（kind='conclusion'，status='ready'），复用现有版本校验与发送链路。
- 每轮事件写入 `todo_events`（type='invest.round' 等），审计进 `audit`。

## 3. Host 侧改动

### 3.1 CaseRunner 扩展（src/case/runner.js，或拆出 src/case/investigator.js）

- `startInvestigation(todoId)`：创建/复用 Case，置 `invest_status='investigating'`，调 `runRound`。
- `runRound(caseId)`：
  1. 装配上下文：事项全部消息（source/supplement/reply/context，复用 `todoMessages`）+ 历史轮次结论与**已问过的问题**（避免重复追问）；
  2. `extractFacts` + `collectEvidence`（现有三层代码检索，不动）；
  3. LLM 判定（改造 `DRAFT_SYSTEM` 为排查判定提示词）：输出 `{ verdict, conclusion{problem,cause,solution,evidence,confidence,suggestedReply}, followup{question,missing} }`；
  4. 写 `investigation_turns`，按 verdict 分支。
- `handleReplyArrived(todoId)`：由 ItemEngine 钩子调用，防抖（对方静默 45 秒，可配置）后 `runRound`。
- `conclude(caseId, conclusion)`：写 `conclusion_json`，置 `concluded`，emit `invest.concluded`。
- `stopInvestigation(caseId)`：人工中止，回 `idle`，保留已产生的轮次记录。

### 3.2 自动追问的发送通道

- 复用 `Sender.deliver()`（幂等、限流、审计、AI 标注都在）。
- **发送模式开关 `investFollowupSendMode`**（`auto` 直接发送【默认】/ `confirm` 需人工确认）：
  - 设置页暴露为全局配置项；「开始排查」按钮旁放**同源快捷开关**（"追问自动发 / 追问需确认"），点击即切换并持久化——单一真源，都走 CONFIG_FIELDS 白名单；
  - confirm 模式下判定 need_info 后，追问草稿**停在面板**，显示"需要再次发送信息：xxx"，人工点〔发送追问〕才外发；重要关键问题可临时切到该模式先人工审核。
- 闸门（在 Investigator 内判定，不绕过 sender）：
  - 追问轮次上限（默认 3，达到即停轮，面板显示"信息仍不足，建议人工介入"）；
  - 敏感词（现有 `sensitiveWords`）；
  - 同会话 5 分钟 ≤3 条（现有）+ 排查追问每日上限（复用 `autoFollowupDailyLimit` 口径）；
  - **群聊默认不自动追问**：need_info 时生成追问草稿停在面板等人工发；私聊按开关执行；
  - 发送失败：不重试轰炸，置 `invest_status='stopped'` + 失败原因，面板提示人工处理。

### 3.3 ItemEngine 钩子（src/engine/item-engine.js）

`mergeTodo()` 末尾追加：若该事项存在 `invest_status='awaiting_reply'` 的 Case，且新消息方向为对方（direction≠1）且时间晚于 `awaiting_since` → 记录待续轮（防抖队列），到期调 `handleReplyArrived`。模型判定 `resolved`（对方说"好了/解决了"）时同样通知排查侧收尾。

**防抖（debounce）**：对方回复往往连发多条（文字 + 截图 + 补充说明），若每条消息到达都立即触发一轮排查，会基于半截信息重复跑模型、甚至对方还没发完就又追问一次。因此收到新消息后先计时，`investReplyDebounceSec`（默认 45 秒，配置范围 15–180）内又来新消息就重新计时，连续静默满该时长才认为"对方说完了"，触发下一轮排查。

### 3.4 routes.js 新 op

`startInvestigation` / `investigationStatus` / `stopInvestigation` / `sendConclusion`（内部转草稿走既有 `sendDraft` 校验）/ `retryRound`。

### 3.5 定时器（index.js）

- 现有 `loop()` 机制里加一个轻量巡检：`awaiting_reply` 超过 `investAwaitTimeoutHours`（默认 24h）→ 事项加"等待超时"提醒事件，不自动关闭、不自动重发。

### 3.6 事项可见性（todo.js）

- `list()/counts()`：`investigating/awaiting_reply/concluded` 的事项在主队列（open 组）保持可见，`decorate()` 增加 `investStatus/round/concludedAt` 字段供前端出徽标。waiting 页签保留给"人工发送后未开排查"的旧语义。

## 4. Client 侧改动（client.js，ItemDetail 原位办理区）

1. 「办理并生成回复」按钮升级为「开始排查」；按钮旁放「追问自动发 / 追问需确认」快捷开关（与设置页同一配置项 `investFollowupSendMode`，切换即持久化）；「改为追问」保留为手动分支。
2. **排查时间线**：每轮一张轮次卡——"第 N 轮：追问已发送 → 对方回复（摘要）→ 新证据/新判断"。
3. **结论卡**（verdict=concluded 时替换草稿编辑区）：
   - 展示：问题定位 / 原因 / 解决方案 / 证据列表（文件:行号）/ 置信度；
   - 操作：〔发送结论给对方〕（把 suggestedReply 灌入草稿编辑区，走既有发送校验，人工确认）、〔完成事项〕、〔继续追问〕、〔重新排查〕。
4. **等待回复态**：显示"已向对方追问：xxx（第 N 轮），等待回复中"，对方回复自动续轮，无需人工点击；confirm 模式（或群聊）下显示"需要再次发送信息：xxx" + 〔发送追问〕按钮，人工确认后外发。
5. **信息不足停轮态**：显示"已追问 N 轮仍缺：xxx、xxx，建议人工介入"，附〔人工起草〕入口。
6. 列表徽标：排查中（转圈）/ 等待回复（沙漏）/ 已有结论（对勾），点击直达详情。

## 5. 用户流程走查（对照原始诉求）

| 诉求 | 方案落点 |
|---|---|
| 1. 发送后还要能抓取软件上回复的记录 | awaiting_reply 监听 + mergeTodo 钩子自动续轮；syncer 增量同步已有 |
| 2. 根据回复记录重新排查 | runRound 每轮重装配上下文、重跑三层代码检索、重新判定 |
| 3. 排查完不直接发送，面板显示结论 | verdict=concluded 只写 conclusion_json + 结论卡；发送必须人工点〔发送结论给对方〕 |
| 4. 信息不足时显示需要再次发送 | verdict=need_info：自动发追问 + 面板显示"等待对方补充：xxx"；停轮时显示"建议人工介入" |
| 最终 1. 手动点击开始排查 | 「开始排查」按钮，不自动开启 |
| 最终 2. 信息不足自动回复、自动抓取继续排查 | 自动追问（闸门内）→ 对方回复 → 防抖续轮，全程无人工 |
| 最终 3. 完整方案和结论 | 结论卡 + 时间线沉淀，可一键转回复发送 |

## 6. 安全边界汇总

- 结论**永不自动发送**；自动外发的只有 ≤80 字追问，且受「追问自动发 / 需确认」开关控制（默认自动发，重要问题可一键切人工审核）。
- 追问轮次上限 3；同会话 5 分钟 ≤3 条；每日上限；敏感词拦截；群聊默认不自动追问。
- 等待超时只提醒不关闭；发送失败即停轮转人工。
- 全程 todo_events + audit 可回溯；追问与结论外发均带"本消息由 AI 助手代发"标注（现有 composeBody）。

## 7. 分期实施

- **P0（核心闭环）**：schema v5 + Investigator 状态机 + runRound/结论卡 + 「开始排查」按钮 + 人工确认发追问 + 对方回复自动续轮（防抖）+ 手动「检查是否已解决」。自检：selftest-investigation.mjs（mock 模型：一轮出结论 / 两轮追问后出结论 / 轮次上限停轮 / 敏感词拦截 / 发送失败停轮）+ selftest-autoresolve.mjs（解决信号预筛 / 置信度门槛 / 群聊高门槛 / 疑似标记 / 幂等跳过）。
- **P1（全自动）**：追问自动发送闸门全量接入 + 超时巡检 + 群聊开关配置 + 设置页分组 + **批量解决复核定时器 + 解决信号预筛增强**。
- **P2（体验打磨）**：列表徽标、时间线动效、结论导出（挂到任务清单/日报）、疑似已解决提示条。

## 8. 已确认决策（2026-12-03 用户拍板）

1. **发送模式做成开关**：`investFollowupSendMode` = auto（直接发送，默认）/ confirm（需人工确认）；设置页 + 「开始排查」按钮旁快捷开关共用同一配置项，切换即持久化；重要关键问题可临时切人工审核。
2. **群聊默认不自动追问**：need_info 时生成追问草稿停在面板，人工确认后发送。
3. **防抖默认 45 秒**，做成配置项 `investReplyDebounceSec`（15–180 秒可调）；轮次上限 3、等待超时 24h 按默认执行。
4. **保留 AI 代发标注**：追问与结论外发均带"本消息由 AI 助手代发"。

## 9. 事项解决复核（Auto-Resolve）· 2026-12-03 追加

### 9.1 背景与现状缺口

现有增量路径已支持 resolved 判定（`ItemEngine.apply()` 的 `decision='resolved'` → `resolveTodo()` 置 done），但存在漏判，根因是**确认消息进不了判定队列**：

- 对方的确认往往很短（"好了""解决了，谢谢"），普通群里不 @我 时被 route 判为 no_action/attention，根本没送进模型；
- 事项生成后对方在闲聊中顺带说"已经好了"，同样不进队列。

### 9.2 三条复核路径

1. **增量预筛增强**（修复漏判根因）：`prepare()` 的 route 判定处，同会话存在活跃事项（open/waiting）且消息来自对方、命中解决信号规则（好了|解决了|可以了|没问题了|搞定|已处理|已修复 等，排除"还没好/不行/还是不行"等否定）→ 强制送模型做 merge/resolved 判定，复用现有 decide，不新增模型调用路径。
2. **批量复核**（兜底）：`ItemEngine.reviewResolutions()`——对活跃事项（open/waiting/snoozed）中"会话在 `last_resolved_check_at` 之后有新消息"的，按 last_activity_at 倒序每轮最多 10 个，送模型判断"该事项是否已在对话中被确认解决"，输出 `{ resolved, confidence, evidenceUid, summary }`。
   - 定时：挂现有 loop 低频执行（`resolveCheckIntervalSec`，默认 1800 秒）；
   - 手动：事项详情「检查是否已解决」按钮 → routes.js 新 op `reviewResolutions`（单事项或全量）。
3. **排查闭环内收尾**：排查中（investigating/awaiting_reply）的事项，续轮判定或增量 resolved 判定命中时，排查侧同步收尾（concluded/stopped），不重复判定。

### 9.3 判定与执行

- **置信度门槛**：`autoResolveConfidence`（默认 0.75）；群聊门槛更高（默认 0.85——群内"好了"可能不是事项提出者说的）。
- 达标 → `resolveTodo()` 置 done + 事件 `auto.resolved`（payload：判定依据消息 uid、模型 summary、置信度）+ audit，**事项自动移出队列**。
- 不达标但 resolved=true → 写 `suspected_resolved_at` + 事件，事项保留在队列并显示"疑似已解决，待确认"提示条，一键〔确认完成〕/〔还没解决〕。
- **我方消息不算解决证据**：我自己说"已修复你试试"不能判定完成，必须对方确认（direction≠1 校验）。
- **复核幂等**：`last_resolved_check_at` 记录每事项上次复核时间，会话无新消息的事项直接跳过，不重复烧 token。

### 9.4 "删除并取消"的语义（重要设计决策）

不物理删除事项记录，而是**自动完成（status='done'）**：

- 效果等同"从队列里删除并取消"——done 项不出现在待处理/等待页签，队列清爽；
- 但保留完整消息关联、事件时间线与审计记录，**误判可一键恢复**（现有 restore 能力）；
- 物理删除会破坏审计链与恢复能力，一旦误判（对方"好了"只是客气话）将无法找回，故不采用。

### 9.5 配置项（进 CONFIG_FIELDS 白名单）

- `autoResolveEnabled`（默认 true）：解决复核总开关；
- `autoResolveConfidence`（默认 0.75）：私聊自动完成门槛（群聊固定 +0.1）；
- `resolveCheckIntervalSec`（默认 1800）：批量复核间隔。

### 9.6 UI

- 事项详情操作区：「检查是否已解决」按钮（手动触发单事项复核）；
- 自动完成走现有 emit item.updated 通知，审计页可见 `auto.resolved` 事件；
- 疑似已解决：事项卡提示条 + 〔确认完成〕〔还没解决〕快捷操作。

## 10. P0 实施记录（2026-12-03）

已完成，自检 selftest-investigation（33 项）/ selftest-autoresolve（20 项）全部通过，既有 8 个自检回归通过：

- **schema v5**：cases 加 invest_status / round / conclusion_json / awaiting_since / last_reply_at；新表 investigation_turns；todos 加 last_resolved_check_at / suspected_resolved_at。
- **src/case/investigator.js**：排查状态机（start / stop / runRound / handleReplyArrived / concludeByResolution / reviewResolution / resolveNow），防抖定时器与 dispose。
- **CaseRunner.markDraftSent**：排查活跃状态不置 waiting（保持主队列可见）；pending_send 追问人工发送后推进到 awaiting_reply。
- **ItemEngine**：mergeTodo 钩子（对方消息 → scheduleReplyCheck 防抖续轮）、resolveTodo 钩子（concludeByResolution 收尾）；investigator 以属性注入避免装配顺序耦合。
- **routes.js 新 op**：startInvestigation / stopInvestigation / reviewResolution；openTodo 返回 investigation（含 sendMode）。
- **client.js**：InvestigationPanel（状态条 + 轮次时间线 + 结论卡 + 编辑并发送结论 / 完成 / 重新排查）；办理入口改为「开始排查」+「追问自动发 / 需确认」快捷开关（与设置页同一配置项）+「检查是否已解决」；列表排查徽标与"疑似已解决"；排查活跃时 12 秒轮询详情自动出结论。
- **配置项**（CONFIG_FIELDS auto 组）：investFollowupSendMode / investReplyDebounceSec / investMaxRounds / autoResolveEnabled / autoResolveConfidence。

## 11. P1 实施记录（2026-12-05）

三项全部落地，自检 selftest-autoresolve 扩展到 39 项全过，10 个自检全部回归通过：

1. **解决信号预筛**（根治增量漏判）：`rules.js` 新增 `isResolutionSignal()`——命中「好了/解决了/可以了/没问题了/搞定/已修复」等确认语、排除「还是不行/还没好/没解决/又出现」等否定、要求整段就是一句确认（>40 字或夹带新问句不算）。`item-engine.js` 的 `prepare()` 在有活跃事项且对方发来解决信号时强制入队送模型做 merge/resolved 判定，不再因"短消息不 @我"被路由丢掉。`ITEM_SYSTEM` 第 5 条同步补强。
2. **批量解决复核定时器**：`investigator.reviewResolutions({limit, force})` 扫 open/waiting/snoozed 事项，只处理"会话在 `last_resolved_check_at` 之后有新消息"的（`hasNewMessageSince` 幂等判据），每轮最多 10 项，单条失败不影响其它。定时挂 `resolveCheckIntervalSec`（默认 1800 秒）；面板队列头部新增「检查已解决」按钮一键清存量（op `reviewResolutions`）。
3. **追问等待超时巡检**：`investigator.checkAwaitingTimeout()` 对 `awaiting_reply` 且 `awaiting_since` 超 `investAwaitTimeoutHours`（默认 24h）的事项写 `invest.timeout` 事件并通知面板，**不关闭事项、不自动重发**；用 `settings[key='investTimeout:<caseId>']` 标记保证同一事项只提醒一次。

新增配置项：`resolveCheckIntervalSec`（批量复核间隔）、`investAwaitTimeoutHours`（追问超时）。新 op：`reviewResolutions` / `checkInvestTimeout`。

## 12. P2 实施记录（2026-12-05）

四项全部落地，自检 `selftest-p2.mjs`（18 项）通过，11 个自检全部回归通过：

1. **列表徽标**：事项卡按 `investStatus` 显示「排查中 / 等待回复 / 待发追问 / 已有结论 / 排查停止」，`suspected_resolved_at` 显示「疑似已解决」，与已有状态徽标并存。
2. **时间线动效**：`.epcp-investTurn` 轮次卡逐条淡入（`epcpTurnIn` 0.28s），进行中的最后一轮圆点呼吸（`epcpPulse`）；轮次卡按结论/追问/停止着色（左框线 + 圆点），补充「仍缺 N 项」明细；结论卡 `.epcp-investConclusion` 带成功色左边框与淡入。全部动画在 `prefers-reduced-motion: reduce` 下自动关闭。
3. **结论导出**：`ReportEngine.conclusionsOf(from,to)` 读 `cases.conclusion_json`（只读，**不改任务清单生成逻辑**），`exportConclusions({from,to,format})` 支持 json / excel / csv / markdown，文件名 `排查结论_<from>_<to>`；任务清单页头部新增「导出排查结论」按钮（沿用当前选区间的 from/to）。空区间明确报错。新 op：`listConclusions` / `exportConclusions`。
4. **疑似已解决提示条**：详情页「需要我做什么」下方显示 `InlineAlert`（warning），带〔确认完成〕〔还没解决〕两个操作；「还没解决」走 `investigator.clearSuspected(todoId)`，清除 `suspected_resolved_at` 并刷新 `last_resolved_check_at`（避免下一轮复核立刻标回来），写 `suspect.cleared` 事件。新 op：`clearSuspectedResolved`。

至此排查闭环 P0 / P1 / P2 全部完成。
