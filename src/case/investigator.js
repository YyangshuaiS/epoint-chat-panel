/**
 * 排查闭环（2026-12-03 设计文档第 3 节）。
 *
 * 把"一次性草稿生成"升级为挂在事项上的多轮排查状态机：
 *   idle → investigating →（need_info）→ awaiting_reply →（对方回复）→ investigating …
 *                         →（concluded）→ concluded（结论只落面板，人工确认后发送）
 *
 * 安全边界：
 *   - 自动外发的只有 ≤80 字追问，且仅私聊 + investFollowupSendMode=auto + 无敏感词；
 *   - 结论永不自动发送；轮次达到 investMaxRounds 后停轮转人工；
 *   - 发送失败即停轮，不重试轰炸。
 */
import { randomUUID } from 'node:crypto';
import { readClaudeSections } from './code-search.js';
import { buildSessionCard, projectBasisText, clampReply } from './runner.js';

/** 排查状态机的全部状态。 */
export const INVEST_STATUS = {
  IDLE: 'idle',
  INVESTIGATING: 'investigating',
  PENDING_SEND: 'pending_send',
  AWAITING_REPLY: 'awaiting_reply',
  CONCLUDED: 'concluded',
  STOPPED: 'stopped'
};

const INVEST_SYSTEM = `你是新点公共资源交易系统的排查助手，正在对来自即时通讯的问题事项做多轮代码排查。
每轮你会收到：事项与会话消息记录（含我方已发出的追问与对方的回复）、历史轮次已问过的问题、项目约定章节索引、代码检索命中。

你的任务：判定当前信息是否足够给出排查结论。

硬规则：
1. verdict 只能是 concluded（信息足够，给出结论）或 need_info（仍缺关键信息，需要追问）。
2. 结论的 solution 必须可执行：定位到具体页面/菜单/代码位置，说明原因与处理办法；依据不足时禁止编造，改判 need_info。
3. conclusion.suggestedReply 是最终发给对方的 IM 正文：像同事正常说话，80–200 字，禁止标题、列表符号、文件路径、行号、检索过程。
4. followup.question 是发给对方的追问：20–60 字，最多问 2 个最关键的缺失信息，不要重复"已问过的问题"里的问题。
5. 引用代码只能来自"检索命中"，且只写进 evidenceUsed，不进正文。
6. 对方已明确表示问题解决时，直接判 concluded，solution 写明对方已确认解决。

输出 JSON 对象：
{
  "verdict": "concluded 或 need_info",
  "conclusion": { "problem": "问题定位（一句话）", "cause": "原因分析", "solution": "解决方案与处理建议", "confidence": 0到1的小数, "suggestedReply": "发给对方的正文" },
  "followup": { "question": "追问正文", "missing": ["仍缺的信息"], "confidence": 0到1的小数 },
  "evidenceUsed": ["文件:行号"]
}
verdict=concluded 时 conclusion 必填；verdict=need_info 时 followup 必填。
不要输出 JSON 以外的任何内容。`;

const RESOLVE_SYSTEM = `你是即时通讯事项的复核助手。给定一个事项（标题/摘要/诉求）和该会话的近期消息，判断对方提出的问题是否已经在对话中被确认解决。

判定规则：
1. 只有对方（提出人或其同事）明确表示问题已解决（如"好了""可以了""没问题了""解决了，谢谢"）才判 resolved=true；
2. 我方（经办人）说"已修复/已处理/你试试"，但对方没有回应确认，判 resolved=false；
3. 对方明确表示"还是不行/还有问题/没解决"，判 resolved=false；
4. 消息与该事项无关或无法判断，判 resolved=false，不要猜。

输出 JSON 对象：{ "resolved": true或false, "confidence": 0到1的小数, "evidenceUid": "判断依据的消息uid，没有则空字符串", "summary": "一句话说明判断依据" }
不要输出 JSON 以外的任何内容。`;

export class Investigator {
  constructor({ store, config, llm, logger, caseRunner, sender, emit }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
    this.caseRunner = caseRunner;
    this.sender = sender;
    this.emit = emit || null;
    /** 防抖定时器：todoId → timer。 */
    this.replyTimers = new Map();
    /** 轮次执行中的 Case，防重入。 */
    this.running = new Set();
  }

  // ---------------------------------------------------------------- 查询

  caseOf(todoId) {
    return this.store.get('SELECT * FROM cases WHERE todo_id = ? ORDER BY created_at DESC LIMIT 1', todoId);
  }

  statusOf(todoId) {
    const row = this.caseOf(todoId);
    return row ? String(row.invest_status || 'idle') : 'idle';
  }

  view(caseId) {
    const row = this.store.get('SELECT * FROM cases WHERE id = ?', caseId);
    if (!row) return null;
    return {
      caseId: row.id,
      todoId: row.todo_id,
      investStatus: String(row.invest_status || 'idle'),
      round: Number(row.round || 0),
      awaitingSince: Number(row.awaiting_since || 0),
      lastReplyAt: Number(row.last_reply_at || 0),
      conclusion: safeJson(row.conclusion_json) || null,
      turns: this.turnsOf(caseId)
    };
  }

  turnsOf(caseId) {
    return this.store.all(
      `SELECT round, verdict, followup_text, missing_json, evidence_json, error, created_at
       FROM investigation_turns WHERE case_id = ? ORDER BY round ASC, created_at ASC LIMIT 30`,
      caseId
    ).map((row) => ({
      round: Number(row.round || 0),
      verdict: String(row.verdict || ''),
      followupText: String(row.followup_text || ''),
      missing: safeJson(row.missing_json) || [],
      evidenceCount: (safeJson(row.evidence_json) || []).length,
      error: String(row.error || ''),
      createdAt: Number(row.created_at || 0)
    }));
  }

  // ---------------------------------------------------------------- 排查控制

  /** 开始（或重新开始）排查：reset=true 时轮次归零、清结论。 */
  async start(todoId, { reset = false } = {}) {
    const item = this.caseRunner.createFromTodo(todoId);
    if (reset) {
      this.patchCase(item.id, { round: 0, conclusion_json: '', awaiting_since: 0, last_reply_at: 0 });
    }
    this.addTodoEvent(todoId, 'invest.start', { reset });
    return this.runRound(item.id, { reason: reset ? 'reset' : 'manual' });
  }

  /** 人工中止：保留已产生的轮次记录。 */
  stop(todoId, reason = 'user') {
    const row = this.caseOf(todoId);
    if (!row) throw new Error('该事项还没有排查记录');
    this.patchCase(row.id, { invest_status: INVEST_STATUS.STOPPED });
    this.addTodoEvent(todoId, 'invest.stopped', { reason });
    this.notifyTodo(todoId);
    return this.view(row.id);
  }

  /**
   * 跑一轮排查：装配上下文 → 三层代码检索 → 模型判定 → 分支（结论 / 追问）。
   * 任何失败都停轮转人工，绝不卡在 investigating。
   */
  async runRound(caseId, { reason = 'manual' } = {}) {
    if (this.running.has(caseId)) return this.view(caseId);
    this.running.add(caseId);
    try {
      const row = this.store.get('SELECT * FROM cases WHERE id = ?', caseId);
      if (!row) throw new Error('排查会话不存在');
      const todo = row.todo_id ? this.store.get('SELECT * FROM todos WHERE id = ?', row.todo_id) : null;
      const maxRounds = Math.min(6, Math.max(1, Number(this.config.investMaxRounds) || 3));
      const round = Number(row.round || 0) + 1;

      if (round > maxRounds) {
        this.patchCase(caseId, { invest_status: INVEST_STATUS.STOPPED });
        this.addTurn(caseId, { round: Number(row.round || 0), verdict: 'stopped', error: '达到追问轮次上限，建议人工介入' });
        this.addTodoEvent(row.todo_id, 'invest.stopped', { round: Number(row.round || 0), reason: 'max-rounds' });
        this.notifyTodo(row.todo_id);
        return this.view(caseId);
      }

      this.patchCase(caseId, { invest_status: INVEST_STATUS.INVESTIGATING, round });
      this.notifyTodo(row.todo_id);

      // 每轮重新装配消息：续轮时把新到达的对方回复一并纳入
      const base = this.caseRunner.get(caseId);
      const context = {
        ...base.context,
        messages: row.todo_id ? this.caseRunner.todoMessages(row.todo_id) : (base.context.messages || [])
      };
      const item = { ...base, context };
      const project = (this.config.projects || []).find((entry) => entry.id === row.project_id) || null;
      const facts = this.caseRunner.extractFacts(item);
      const { evidence, missing } = this.caseRunner.collectEvidence(item, project, facts);
      const turns = this.turnsOf(caseId);
      const asked = turns.filter((turn) => turn.verdict === 'need_info' && turn.followupText).map((turn) => turn.followupText);
      const claudeSections = project && project.claudeMdPath ? readClaudeSections(project.claudeMdPath) : { exists: false, sections: [] };
      const card = buildSessionCard({ item, project, facts, claudeSections, projectBasis: projectBasisText(item.context) });

      let verdict;
      try {
        const raw = await this.llm.completeJson({
          system: INVEST_SYSTEM,
          prompt: this.buildPrompt({ item, card, claudeSections, evidence, missing, asked, messages: context.messages || [] }),
          maxTokens: 3000
        });
        verdict = normalizeVerdict(raw);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`排查轮次 ${round} 失败：${message}`);
        this.patchCase(caseId, { invest_status: INVEST_STATUS.STOPPED });
        this.addTurn(caseId, { round, verdict: 'error', error: message, inputVersion: todo ? Number(todo.version || 1) : 0 });
        this.addTodoEvent(row.todo_id, 'invest.stopped', { round, error: message });
        this.notifyTodo(row.todo_id);
        return this.view(caseId);
      }

      if (verdict.verdict === 'concluded') {
        const conclusion = {
          problem: verdict.conclusion.problem,
          cause: verdict.conclusion.cause,
          solution: verdict.conclusion.solution,
          confidence: verdict.conclusion.confidence,
          suggestedReply: verdict.conclusion.suggestedReply,
          evidence: verdict.evidenceUsed,
          round,
          concludedAt: Date.now(),
          source: 'investigation'
        };
        const draftId = this.insertDraft(caseId, row.todo_id, {
          kind: 'conclusion',
          mode: 'answer',
          replyText: clampReply(conclusion.suggestedReply || fallbackConclusionReply(conclusion), 'answer'),
          internalSummary: [conclusion.problem, conclusion.cause, conclusion.solution].filter(Boolean),
          evidence,
          missing: verdict.followup.missing
        });
        this.patchCase(caseId, { invest_status: INVEST_STATUS.CONCLUDED, conclusion_json: JSON.stringify(conclusion) });
        this.addTurn(caseId, {
          round,
          verdict: 'concluded',
          evidence_json: evidence,
          missing_json: verdict.followup.missing,
          inputVersion: todo ? Number(todo.version || 1) : 0
        });
        this.addTodoEvent(row.todo_id, 'invest.concluded', { round, confidence: conclusion.confidence, draftId });
        this.notifyTodo(row.todo_id);
        return this.view(caseId);
      }

      // need_info：生成追问草稿，按开关决定自动发送还是停在面板
      const question = clampReply(verdict.followup.question || fallbackFollowup(verdict.followup.missing), 'followup');
      const draftId = this.insertDraft(caseId, row.todo_id, {
        kind: 'followup',
        mode: 'followup',
        replyText: question,
        internalSummary: verdict.followup.missing,
        evidence,
        missing: verdict.followup.missing
      });
      this.addTurn(caseId, {
        round,
        verdict: 'need_info',
        followup_text: question,
        missing_json: verdict.followup.missing,
        evidence_json: evidence,
        inputVersion: todo ? Number(todo.version || 1) : 0
      });

      const conversation = todo
        ? this.store.get('SELECT * FROM conversations WHERE id = ?', todo.conversation_id)
        : null;
      const sensitive = this.hasSensitive(question);
      const isPrivate = conversation && Number(conversation.conversation_type) === 1;
      const autoMode = String(this.config.investFollowupSendMode || 'auto') === 'auto';
      if (conversation && isPrivate && autoMode && !sensitive) {
        const result = await this.sender.deliver({
          conversationType: conversation.conversation_type,
          targetId: conversation.target_id,
          text: question,
          kind: 'invest',
          refId: draftId,
          conversationId: conversation.id
        });
        if (result.ok) {
          this.store.run("UPDATE drafts SET status = 'sent', sent_uid = ? WHERE id = ?", result.messageUId || '', draftId);
          this.patchCase(caseId, { invest_status: INVEST_STATUS.AWAITING_REPLY, awaiting_since: Date.now() });
          this.addTodoEvent(row.todo_id, 'invest.followup_sent', { round, draftId, auto: true, messageUId: result.messageUId || '' });
        } else {
          this.patchCase(caseId, { invest_status: INVEST_STATUS.STOPPED });
          this.addTodoEvent(row.todo_id, 'invest.stopped', { round, error: '追问发送失败：' + (result.message || '未知原因') });
        }
      } else {
        const why = !conversation
          ? '未找到目标会话'
          : !isPrivate
            ? '群聊默认不自动追问'
            : !autoMode
              ? '追问发送方式为需人工确认'
              : '追问命中敏感词';
        this.patchCase(caseId, { invest_status: INVEST_STATUS.PENDING_SEND });
        this.addTodoEvent(row.todo_id, 'invest.followup_pending', { round, draftId, reason: why });
      }
      this.notifyTodo(row.todo_id);
      return this.view(caseId);
    } finally {
      this.running.delete(caseId);
    }
  }

  buildPrompt({ card, claudeSections, evidence, missing, asked, messages }) {
    return [
      card,
      '',
      '## 会话消息记录（按时间升序；"我"是经办人）',
      messages.length
        ? messages.map((message) => `${message.from || '对方'}：${String(message.text || '').slice(0, 300)}`).join('\n')
        : '（无消息）',
      '',
      '## 历史轮次已问过的问题（不要重复问）',
      asked.length ? asked.map((text, index) => `${index + 1}. ${text}`).join('\n') : '（第一轮）',
      '',
      '## 项目约定章节索引',
      claudeSections.exists
        ? claudeSections.sections.map((section) => `- ${section.title}：${section.summary}`).join('\n')
        : '（未找到项目 CLAUDE.md）',
      '',
      '## 检索命中（只能引用这里的文件与行号，且只写进 evidenceUsed）',
      evidence.length
        ? evidence.slice(0, 40).map((hit) => `${hit.relative}:${hit.line} — ${hit.text}`).join('\n')
        : '（无命中）',
      '',
      '## 待补充线索',
      missing.length ? missing.join('；') : '无'
    ].join('\n');
  }

  // ---------------------------------------------------------------- 对方回复续轮

  /**
   * ItemEngine.mergeTodo 钩子：对方新消息并入事项时调用。
   * 只在"等待回复"状态接收，且必须是追问发出之后到达的对方消息。
   * 防抖：静默满 investReplyDebounceSec 才触发下一轮，避免对方连发多条时重复跑模型。
   */
  scheduleReplyCheck(todoId, message) {
    const row = this.caseOf(todoId);
    if (!row || String(row.invest_status || 'idle') !== INVEST_STATUS.AWAITING_REPLY) return false;
    if (!message) return false;
    if (Number(message.direction) === 1) return false;
    if (Number(message.sentTime || 0) <= Number(row.awaiting_since || 0)) return false;
    const sec = Math.min(180, Math.max(15, Number(this.config.investReplyDebounceSec) || 45));
    const old = this.replyTimers.get(todoId);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this.replyTimers.delete(todoId);
      Promise.resolve()
        .then(() => this.handleReplyArrived(todoId))
        .catch((error) => this.logger.warn(`排查续轮失败：${error instanceof Error ? error.message : String(error)}`));
    }, sec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    this.replyTimers.set(todoId, timer);
    return true;
  }

  async handleReplyArrived(todoId) {
    const row = this.caseOf(todoId);
    if (!row || String(row.invest_status || 'idle') !== INVEST_STATUS.AWAITING_REPLY) return null;
    this.patchCase(row.id, { last_reply_at: Date.now() });
    this.addTodoEvent(todoId, 'invest.reply_arrived', {});
    return this.runRound(row.id, { reason: 'reply' });
  }

  /** 增量路径判定 resolved（对方说"好了"）后：排查侧同步收尾。 */
  concludeByResolution(todoId, summary) {
    const row = this.caseOf(todoId);
    if (!row) return;
    const status = String(row.invest_status || 'idle');
    if (![INVEST_STATUS.INVESTIGATING, INVEST_STATUS.PENDING_SEND, INVEST_STATUS.AWAITING_REPLY].includes(status)) return;
    this.patchCase(row.id, {
      invest_status: INVEST_STATUS.CONCLUDED,
      conclusion_json: JSON.stringify({
        problem: row.title || '',
        cause: '',
        solution: summary || '对方已确认问题解决',
        confidence: 1,
        suggestedReply: '',
        source: 'resolution',
        concludedAt: Date.now()
      })
    });
    this.addTodoEvent(todoId, 'invest.concluded', { by: 'resolution', summary: String(summary || '').slice(0, 200) });
    this.notifyTodo(todoId);
  }

  // ---------------------------------------------------------------- 解决复核（设计文档第 9 节）

  /** 手动/批量复核：根据会话近期消息判断事项是否已被对方确认解决。 */
  async reviewResolution(todoId) {
    const todo = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    if (!todo) throw new Error('事项不存在');
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', todo.conversation_id);
    const since = Math.max(
      Number(todo.first_source_at || todo.created_at || 0) - 60 * 60 * 1000,
      Date.now() - 7 * 24 * 3600 * 1000
    );
    const rows = this.store.all(
      `SELECT message_uid AS uid, sender_name AS senderName, direction, content_text AS text, sent_time AS sentTime
       FROM messages WHERE conversation_id = ? AND sent_time >= ? ORDER BY sent_time DESC LIMIT 30`,
      todo.conversation_id, since
    ).reverse();

    let verdict = { resolved: false, confidence: 0, evidenceUid: '', summary: rows.length ? '' : '会话里没有可判定的消息' };
    if (rows.length) {
      const raw = await this.llm.completeJson({
        system: RESOLVE_SYSTEM,
        prompt: [
          `事项标题：${todo.title}`,
          `事项摘要：${String(todo.summary || todo.ask || '').slice(0, 300)}`,
          '',
          '## 会话近期消息（按时间升序；"我"是经办人）',
          ...rows.map((row) => `- [${row.uid}] ${Number(row.direction) === 1 ? '我' : (row.senderName || '对方')}：${String(row.text || '').slice(0, 200)}`)
        ].join('\n'),
        maxTokens: 600
      });
      verdict = normalizeResolveVerdict(raw);
    }

    const now = Date.now();
    const isGroup = conversation && Number(conversation.conversation_type) === 3;
    const base = Number(this.config.autoResolveConfidence) || 0.75;
    const threshold = isGroup ? Math.min(0.95, base + 0.1) : base;
    this.store.run('UPDATE todos SET last_resolved_check_at = ? WHERE id = ?', now, todoId);

    if (verdict.resolved && verdict.confidence >= threshold) {
      this.resolveNow(todo, { ...verdict, threshold, by: 'review' });
      return { resolved: true, auto: true, suspected: false, ...verdict, threshold };
    }
    if (verdict.resolved) {
      this.store.run('UPDATE todos SET suspected_resolved_at = ? WHERE id = ?', now, todoId);
      this.addTodoEvent(todoId, 'suspect.resolved', { summary: verdict.summary, confidence: verdict.confidence, threshold });
      this.notifyTodo(todoId);
      return { resolved: true, auto: false, suspected: true, ...verdict, threshold };
    }
    return { resolved: false, auto: false, suspected: false, ...verdict, threshold };
  }

  /**
   * 批量解决复核（2026-12-03 P1，设计文档第 9.2 节路径 2）。
   *
   * 定时兜底：把"会话在上次复核之后有新消息"的活跃事项送模型判断是否已被确认解决。
   * - 只处理 open/waiting/snoozed（done/dismissed 不再复核）；
   * - 会话无新消息的事项直接跳过（`last_resolved_check_at` 保证幂等，不重复烧 token）；
   * - 按 last_activity_at 倒序，每轮最多 limit 个，避免一次跑太久；
   * - 单条失败只记日志，不影响其它事项。
   */
  async reviewResolutions({ limit = 10, force = false } = {}) {
    if (this.config.autoResolveEnabled === false) return { scanned: 0, skipped: true, reason: '自动解决复核已关闭' };
    const rows = this.store.all(
      `SELECT id, title, last_resolved_check_at, last_activity_at FROM todos
       WHERE merged_into IS NULL AND status IN ('open','waiting','snoozed')
       ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC LIMIT ?`,
      Math.min(Math.max(Number(limit) || 10, 1), 50)
    );
    let scanned = 0;
    let resolved = 0;
    let suspected = 0;
    let failed = 0;
    for (const row of rows) {
      // 会话在上次复核之后没有新消息就不必再问模型
      if (!force && !this.hasNewMessageSince(row.id, Number(row.last_resolved_check_at || 0))) continue;
      scanned += 1;
      try {
        const result = await this.reviewResolution(row.id);
        if (result && result.auto) resolved += 1;
        else if (result && result.suspected) suspected += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(`批量复核失败（${row.id}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (scanned) this.logger.info(`批量解决复核：检查 ${scanned} 项，自动完成 ${resolved} 项，疑似 ${suspected} 项，失败 ${failed} 项`);
    return { scanned, resolved, suspected, failed, candidates: rows.length };
  }

  /**
   * 清除"疑似已解决"标记（用户判定还没解决）。
   * 同时刷新复核时间，避免下一轮批量复核立刻又标回来。
   */
  clearSuspected(todoId) {
    const todo = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    if (!todo) throw new Error('事项不存在');
    this.store.run(
      'UPDATE todos SET suspected_resolved_at = 0, last_resolved_check_at = ? WHERE id = ?',
      Date.now(),
      todoId
    );
    this.addTodoEvent(todoId, 'suspect.cleared', { by: 'user' });
    this.notifyTodo(todoId);
    return { ok: true, todoId };
  }

  /** 该事项的会话在上次复核之后是否有新消息（幂等判据）。 */
  hasNewMessageSince(todoId, since) {
    const todo = this.store.get('SELECT conversation_id, last_activity_at FROM todos WHERE id = ?', todoId);
    if (!todo) return false;
    const row = this.store.get(
      'SELECT MAX(sent_time) AS latest FROM messages WHERE conversation_id = ?',
      todo.conversation_id
    );
    const latest = Number((row && row.latest) || 0);
    if (!latest) return false;
    if (since && latest <= since) return false;
    return latest > Math.max(since, Number(todo.last_activity_at || 0) - 1);
  }

  /**
   * 等待回复超时巡检（2026-12-03 P1，设计文档第 3.5 节）。
   *
   * 追问发出后对方长期不回：只加提醒事件、不关闭事项、不自动重发。
   * 同一事项只提醒一次（`timeout_notified_at`），避免每轮巡检刷屏。
   */
  checkAwaitingTimeout() {
    const hours = Math.max(1, Number(this.config.investAwaitTimeoutHours) || 24);
    const deadline = Date.now() - hours * 3600 * 1000;
    const rows = this.store.all(
      `SELECT id, todo_id, awaiting_since, round FROM cases
       WHERE invest_status = 'awaiting_reply' AND awaiting_since > 0 AND awaiting_since < ?`,
      deadline
    );
    let notified = 0;
    for (const row of rows) {
      const marker = this.timeoutMarkerOf(row.id);
      if (marker) continue;
      this.store.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'investTimeout:' + row.id,
        String(Date.now())
      );
      this.addTodoEvent(row.todo_id, 'invest.timeout', {
        round: Number(row.round || 0),
        awaitingSince: Number(row.awaiting_since || 0),
        hours
      });
      this.notifyTodo(row.todo_id);
      notified += 1;
    }
    if (notified) this.logger.info(`排查等待超时巡检：${notified} 个事项已提醒（超过 ${hours} 小时未回复）`);
    return { notified, checked: rows.length, hours };
  }

  timeoutMarkerOf(caseId) {
    const row = this.store.get('SELECT value FROM settings WHERE key = ?', 'investTimeout:' + caseId);
    return row ? Number(row.value) || 0 : 0;
  }

  /** 达标自动完成：从队列移出，保留记录可恢复（不物理删除）。 */
  resolveNow(todo, verdict) {
    const now = Date.now();
    this.store.run(
      `UPDATE todos SET status = 'done', needs_action_since = 0, version = ?, updated_at = ? WHERE id = ?`,
      Number(todo.version || 1) + 1, now, todo.id
    );
    this.addTodoEvent(todo.id, 'auto.resolved', {
      summary: verdict.summary,
      confidence: verdict.confidence,
      evidenceUid: verdict.evidenceUid,
      by: verdict.by || 'review'
    });
    try {
      this.store.run(
        'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        randomUUID(),
        'todo.auto_resolve',
        todo.id,
        JSON.stringify({ summary: verdict.summary, confidence: verdict.confidence, evidenceUid: verdict.evidenceUid }),
        'ok',
        'system',
        now
      );
    } catch {
      /* 审计失败不影响复核结果 */
    }
    this.concludeByResolution(todo.id, verdict.summary || '对方已确认解决');
    this.notifyTodo(todo.id);
  }

  // ---------------------------------------------------------------- 基础设施

  patchCase(caseId, patch) {
    const fields = [];
    const params = [];
    for (const [key, value] of Object.entries(patch)) {
      fields.push(`${key} = ?`);
      params.push(value);
    }
    if (!fields.length) return;
    params.push(caseId);
    this.store.run(`UPDATE cases SET ${fields.join(', ')} WHERE id = ?`, ...params);
  }

  addTurn(caseId, { round, verdict, followup_text = '', evidence_json = '[]', missing_json = '[]', error = '', inputVersion = 0 }) {
    this.store.run(
      `INSERT INTO investigation_turns (id, case_id, round, verdict, input_version, evidence_json, missing_json, followup_text, sent_uid, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      randomUUID(),
      caseId,
      Number(round || 0),
      String(verdict || ''),
      Number(inputVersion || 0),
      typeof evidence_json === 'string' ? evidence_json : JSON.stringify(evidence_json || []),
      typeof missing_json === 'string' ? missing_json : JSON.stringify(missing_json || []),
      String(followup_text || ''),
      String(error || ''),
      Date.now()
    );
  }

  /** 排查产生的草稿：结论（kind=conclusion）与追问（kind=followup）。 */
  insertDraft(caseId, todoId, { kind, mode, replyText, internalSummary, evidence, missing }) {
    const draftId = randomUUID();
    const todoRow = todoId ? this.store.get('SELECT version FROM todos WHERE id = ?', todoId) : null;
    this.store.run(
      `INSERT INTO drafts (id, case_id, kind, content, reply_text, internal_summary, evidence_json,
         missing_json, based_on_version, version, mode, ai_meta, status, sent_uid, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'ready', '', ?)`,
      draftId,
      caseId,
      kind,
      replyText,
      replyText,
      JSON.stringify((internalSummary || []).slice(0, 3)),
      JSON.stringify((evidence || []).slice(0, 40)),
      JSON.stringify((missing || []).slice(0, 3)),
      todoRow ? Number(todoRow.version || 1) : 0,
      mode,
      JSON.stringify({ source: 'investigation' }),
      Date.now()
    );
    return draftId;
  }

  addTodoEvent(todoId, type, payload) {
    if (!todoId) return;
    this.store.run(
      'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
      randomUUID(),
      todoId,
      type,
      JSON.stringify(payload || {}),
      Date.now()
    );
  }

  hasSensitive(text) {
    const words = this.config.sensitiveWords || [];
    const haystack = String(text || '');
    return words.some((word) => word && haystack.includes(String(word)));
  }

  notifyTodo(todoId) {
    if (!todoId || !this.emit) return;
    try {
      this.emit('item.updated', { todoId, kind: 'investigation' });
    } catch {
      /* 通知失败不影响主流程 */
    }
  }

  /** 插件卸载时清理防抖定时器。 */
  dispose() {
    for (const timer of this.replyTimers.values()) clearTimeout(timer);
    this.replyTimers.clear();
  }
}

// ---------------------------------------------------------------- 归一化与兜底

function normalizeVerdict(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const verdict = String(value.verdict || (value.conclusion ? 'concluded' : 'need_info'));
  const conclusion = value.conclusion && typeof value.conclusion === 'object' ? value.conclusion : {};
  const followup = value.followup && typeof value.followup === 'object' ? value.followup : {};
  return {
    verdict: verdict === 'concluded' ? 'concluded' : 'need_info',
    conclusion: {
      problem: String(conclusion.problem || '').slice(0, 120),
      cause: String(conclusion.cause || '').slice(0, 500),
      solution: String(conclusion.solution || '').slice(0, 800),
      confidence: clamp01(conclusion.confidence),
      suggestedReply: String(conclusion.suggestedReply || '').trim()
    },
    followup: {
      question: String(followup.question || '').trim(),
      missing: pickArray(followup.missing),
      confidence: clamp01(followup.confidence)
    },
    evidenceUsed: pickArray(value.evidenceUsed)
  };
}

function normalizeResolveVerdict(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    resolved: value.resolved === true || value.resolved === 'true',
    confidence: clamp01(value.confidence),
    evidenceUid: String(value.evidenceUid || '').trim(),
    summary: String(value.summary || '').slice(0, 200)
  };
}

function fallbackConclusionReply(conclusion) {
  const problem = String(conclusion.problem || '该问题');
  const solution = String(conclusion.solution || '').replace(/\s+/g, ' ').slice(0, 120);
  return `已经排查清楚了：${problem}。${solution ? '处理办法：' + solution + '。' : ''}有其它问题随时找我。`;
}

function fallbackFollowup(missing) {
  const list = (missing || []).slice(0, 2).join('和');
  return `麻烦再补充一下${list || '具体页面地址和完整报错'}，我确认后回复你。`;
}

function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0.5;
  return Math.min(1, Math.max(0, number));
}

function pickArray(input) {
  if (!Array.isArray(input)) return [];
  return input.map((item) => String(item || '')).filter(Boolean).slice(0, 5);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
