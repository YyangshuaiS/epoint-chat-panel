/**
 * 事项（待办）查询与状态机（重设计 2026-12-01 第 7 / 8 章）。
 *
 * 生成逻辑已迁到 ItemEngine；本文件只负责：
 *   - 主队列 / 等待 / 稍后 / 过期 的查询与排序；
 *   - 状态迁移：open → waiting → done，辅以 snoozed / expired / dismissed；
 *   - 事项详情：按时间排序的来源消息、事件时间线、当前草稿；
 *   - 关注摘要：未进主队列的弱信号消息。
 */
import { randomUUID } from 'node:crypto';
import { matchSuppression } from './rules.js';

/** 详情页一次最多带多少条来源消息（避免首屏拼接整段历史）。 */
const DETAIL_MESSAGE_LIMIT = 60;

export class TodoEngine {
  constructor({ store, config, llm, logger, syncer, items }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
    this.syncer = syncer;
    this.items = items;
    this.running = false;
  }

  /**
   * 扫描一轮：登记未分析消息 → 分析队列 → 过期处理。
   * 接口名保留给面板与定时器，但语义已从"重扫全部历史"改为"消费增量队列"。
   * immediate=true 表示用户手动触发的「分析新消息」：忽略私聊静默等待（next_retry_at），
   * 但历史时效闸门照旧，已定性的消息也不会重算。
   */
  async scan({ force = false, immediate = false } = {}) {
    if (this.running) return { skipped: true, reason: 'already-running' };
    this.running = true;
    const runId = randomUUID();
    const startedAt = Date.now();
    const errors = [];
    try {
      if (!this.items) throw new Error('事项引擎未装配');
      const enqueued = this.items.enqueue({ limit: force ? 1200 : 400 });
      const analyzed = await this.items.analyze({ limit: force ? 40 : 24, immediate });
      const expired = this.items.expire();
      this.store.run(
        'INSERT INTO scan_runs (id, started_at, finished_at, candidates, created, errors) VALUES (?, ?, ?, ?, ?, ?)',
        runId,
        startedAt,
        Date.now(),
        enqueued.queued,
        analyzed.created || 0,
        errors.join('\n')
      );
      return {
        runId,
        candidates: enqueued.queued,
        created: analyzed.created || 0,
        merged: analyzed.merged || 0,
        resolved: analyzed.resolved || 0,
        attention: analyzed.attention || 0,
        expired: expired.expired || 0,
        waiting: analyzed.waiting || 0,
        queued: this.items.queueStats(),
        errors
      };
    } catch (error) {
      this.logger.warn(`扫描失败：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** 到期的稍后事项自动回到待处理。 */
  reviveSnoozed() {
    const now = Date.now();
    const rows = this.store.all(
      "SELECT id, snoozed_until FROM todos WHERE status = 'snoozed' AND snoozed_until > 0 AND snoozed_until <= ?",
      now
    );
    for (const row of rows) {
      this.store.run(
        "UPDATE todos SET status = 'open', snoozed_until = 0, needs_action_since = ?, updated_at = ? WHERE id = ?",
        Number(row.snoozed_until) || now,
        now,
        row.id
      );
      this.addEvent(row.id, 'snooze.end', { until: row.snoozed_until });
    }
    return rows.length;
  }

  /**
   * 主队列查询。
   * @param {{status?: string, priority?: string, project?: string, keyword?: string, conversationType?: number, limit?: number, sort?: string}} options
   */
  list({ status, priority, project, keyword, conversationType, limit = 200, sort = 'queue' } = {}) {
    this.reviveSnoozed();
    const where = ["merged_into IS NULL"];
    const params = [];
    const group = String(status || 'open');
    if (group === 'all') {
      // 不额外过滤
    } else if (group === 'open') {
      where.push("status = 'open'");
    } else if (group === 'waiting') {
      where.push("status = 'waiting'");
    } else if (group === 'snoozed') {
      where.push("status = 'snoozed'");
    } else if (group === 'expired') {
      where.push("status = 'expired'");
    } else if (group === 'done') {
      where.push("status = 'done'");
    } else if (group === 'dismissed') {
      where.push("status = 'dismissed'");
    } else if (group === 'active') {
      where.push("status IN ('open','waiting','snoozed')");
    } else {
      where.push('status = ?');
      params.push(group);
    }
    if (priority && priority !== 'all') {
      where.push('priority = ?');
      params.push(priority);
    }
    if (project && project !== 'all') {
      where.push('project_id = ?');
      params.push(project);
    }
    if (Number(conversationType) === 1 || Number(conversationType) === 3) {
      where.push('conversation_id IN (SELECT id FROM conversations WHERE conversation_type = ?)');
      params.push(Number(conversationType));
    }
    const now = Date.now();
    const order =
      sort === 'recent'
        ? 'COALESCE(last_activity_at, updated_at) DESC'
        : `CASE WHEN due_at > 0 AND due_at < ${Number(now)} THEN 0 ELSE 1 END,
           CASE WHEN COALESCE(is_pinned, 0) = 1 THEN 0 ELSE 1 END,
           CASE responsibility WHEN 'direct' THEN 0 WHEN 'possible' THEN 1 ELSE 2 END,
           COALESCE(NULLIF(needs_action_since, 0), created_at) ASC`;
    const sql = `SELECT * FROM todos WHERE ${where.join(' AND ')}
      ORDER BY ${order} LIMIT ?`;
    params.push(Math.min(Number(limit) || 200, 500));
    let rows = this.store.all(sql, ...params);
    const needle = String(keyword || '').trim().toLowerCase();
    if (needle) {
      rows = rows.filter((row) =>
        [row.title, row.summary, row.ask, row.project_id].join(' ').toLowerCase().includes(needle)
      );
    }
    return rows.map((row) => this.decorate(row));
  }

  /** 队列计数：面板页签上的数字。 */
  counts() {
    this.reviveSnoozed();
    const row = this.store.get(
      `SELECT
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open,
         SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
         SUM(CASE WHEN status = 'snoozed' THEN 1 ELSE 0 END) AS snoozed,
         SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS expired,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN status = 'open' AND responsibility = 'direct' THEN 1 ELSE 0 END) AS direct
       FROM todos WHERE merged_into IS NULL`
    );
    return {
      open: Number((row && row.open) || 0),
      waiting: Number((row && row.waiting) || 0),
      snoozed: Number((row && row.snoozed) || 0),
      expired: Number((row && row.expired) || 0),
      done: Number((row && row.done) || 0),
      direct: Number((row && row.direct) || 0)
    };
  }

  decorate(row) {
    const conversation = this.store.get(
      'SELECT title, conversation_type, target_id, notification_status FROM conversations WHERE id = ?',
      row.conversation_id
    );
    const invest = this.store.get(
      'SELECT invest_status, round FROM cases WHERE todo_id = ? ORDER BY created_at DESC LIMIT 1',
      row.id
    );
    const now = Date.now();
    // 只算真正与事项相关的消息；迁移来的旧卡把整段会话上下文都记成了 context
    const messageCount = Number(
      (this.store.get(
        "SELECT COUNT(*) AS n FROM todo_messages WHERE todo_id = ? AND relation <> 'context'",
        row.id
      ) || {}).n || 0
    );
    const supplement = Number(
      (this.store.get(
        "SELECT COUNT(*) AS n FROM todo_messages WHERE todo_id = ? AND relation IN ('supplement','reply')",
        row.id
      ) || {}).n || 0
    );
    const needsActionSince = Number(row.needs_action_since || 0);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      conversationTitle: conversation ? conversation.title : '',
      conversationType: conversation ? conversation.conversation_type : 1,
      targetId: conversation ? conversation.target_id : '',
      title: row.title,
      summary: row.summary,
      project: row.project_id || '',
      projectSource: row.project_source || '',
      projectMember: row.project_member || '',
      category: row.category,
      priority: row.priority,
      status: row.status,
      ask: row.ask,
      confidence: row.confidence,
      responsibility: row.responsibility || 'possible',
      quiet: Boolean(conversation && Number(conversation.notification_status || 0)),
      notificationStatus: Number(row.notification_status || (conversation ? conversation.notification_status : 0) || 0),
      topicKey: row.topic_key || '',
      anchored: Boolean(row.anchor_message_uid),
      firstSourceAt: Number(row.first_source_at || row.created_at || 0),
      lastActivityAt: Number(row.last_activity_at || row.updated_at || row.created_at || 0),
      needsActionSince,
      waitingMinutes: needsActionSince ? Math.max(0, Math.round((now - needsActionSince) / 60000)) : 0,
      snoozedUntil: Number(row.snoozed_until || 0),
      expiredAt: Number(row.expired_at || 0),
      dueAt: Number(row.due_at || 0),
      pinned: Boolean(Number(row.is_pinned || 0)),
      analysisStatus: row.analysis_status || 'idle',
      version: Number(row.version || 1),
      messageCount,
      hasUpdate: supplement > 0,
      investStatus: invest ? String(invest.invest_status || 'idle') : 'idle',
      investRound: invest ? Number(invest.round || 0) : 0,
      suspectedResolvedAt: Number(row.suspected_resolved_at || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  get(todoId) {
    const row = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    return row ? this.decorate(row) : null;
  }

  /** 事项详情：按 sent_time 升序的来源消息 + 事件时间线 + 最新草稿。 */
  open(todoId) {
    const todo = this.get(todoId);
    if (!todo) return null;
    const messages = this.store.all(
      `SELECT tm.relation AS relation, m.message_uid AS uid, m.sender_id AS senderId,
              m.sender_name AS senderName, m.direction AS direction, m.message_type AS type,
              m.content_text AS text, m.sent_time AS sentTime
       FROM todo_messages tm
       JOIN messages m ON m.message_uid = tm.message_uid
       WHERE tm.todo_id = ?
       ORDER BY m.sent_time DESC
       LIMIT ?`,
      todoId,
      DETAIL_MESSAGE_LIMIT
    ).map((row) => ({
      uid: row.uid,
      relation: row.relation,
      senderId: row.senderId,
      senderName: Number(row.direction) === 1 ? '我' : row.senderName || row.senderId || '',
      direction: Number(row.direction),
      type: row.type,
      text: row.text,
      sentTime: Number(row.sentTime)
    })).reverse();
    const events = this.store.all(
      'SELECT type, payload, created_at FROM todo_events WHERE todo_id = ? ORDER BY created_at ASC LIMIT 40',
      todoId
    ).map((row) => ({
      type: row.type,
      payload: safeJson(row.payload),
      createdAt: Number(row.created_at)
    }));
    const caseRow = this.store.get('SELECT id FROM cases WHERE todo_id = ? ORDER BY created_at DESC LIMIT 1', todoId);
    const draft = caseRow ? this.latestDraft(caseRow.id) : null;
    return {
      todo,
      messages,
      events,
      caseId: caseRow ? caseRow.id : '',
      draft,
      investigation: this.investigationOf(todoId),
      keyMessages: pickKeyMessages(messages, 3)
    };
  }

  /** 排查会话详情：状态机、轮次时间线、结论与追问发送方式（前端原位办理区数据源）。 */
  investigationOf(todoId) {
    const row = this.store.get(
      `SELECT id, invest_status, round, conclusion_json, awaiting_since, last_reply_at
       FROM cases WHERE todo_id = ? ORDER BY created_at DESC LIMIT 1`,
      todoId
    );
    if (!row) return null;
    const turns = this.store.all(
      `SELECT round, verdict, followup_text, missing_json, evidence_json, error, created_at
       FROM investigation_turns WHERE case_id = ? ORDER BY round ASC, created_at ASC LIMIT 30`,
      row.id
    ).map((entry) => ({
      round: Number(entry.round || 0),
      verdict: String(entry.verdict || ''),
      followupText: String(entry.followup_text || ''),
      missing: safeJson(entry.missing_json) || [],
      evidenceCount: (safeJson(entry.evidence_json) || []).length,
      error: String(entry.error || ''),
      createdAt: Number(entry.created_at || 0)
    }));
    return {
      caseId: row.id,
      investStatus: String(row.invest_status || 'idle'),
      round: Number(row.round || 0),
      awaitingSince: Number(row.awaiting_since || 0),
      lastReplyAt: Number(row.last_reply_at || 0),
      conclusion: safeJson(row.conclusion_json) || null,
      turns,
      sendMode: String(this.config.investFollowupSendMode || 'auto')
    };
  }

  latestDraft(caseId) {
    const row = this.store.get(
      'SELECT * FROM drafts WHERE case_id = ? ORDER BY created_at DESC LIMIT 1',
      caseId
    );
    if (!row) return null;
    return {
      id: row.id,
      caseId: row.case_id,
      kind: row.kind,
      mode: row.mode || 'answer',
      replyText: row.reply_text || row.content || '',
      content: row.content || '',
      internalSummary: safeJson(row.internal_summary) || [],
      evidence: safeJson(row.evidence_json) || [],
      missing: safeJson(row.missing_json) || [],
      aiMeta: safeJson(row.ai_meta) || {},
      status: row.status,
      version: Number(row.version || 1),
      basedOnVersion: Number(row.based_on_version || 0),
      sentUid: row.sent_uid,
      createdAt: row.created_at
    };
  }

  /** 状态迁移：写入事件，保证时间线可审计。 */
  updateStatus(todoId, status, payload = {}) {
    const todo = this.get(todoId);
    if (!todo) throw new Error('事项不存在');
    const now = Date.now();
    const patch = { status, updated_at: now, version: Number(todo.version || 1) + 1 };
    if (status === 'open') {
      patch.needs_action_since = Number(todo.needsActionSince) || now;
      patch.expired_at = 0;
      patch.snoozed_until = 0;
    }
    if (status === 'waiting' || status === 'done') patch.needs_action_since = 0;
    this.store.run(
      `UPDATE todos SET status = ?, needs_action_since = COALESCE(?, needs_action_since),
         expired_at = COALESCE(?, expired_at), snoozed_until = COALESCE(?, snoozed_until),
         version = ?, updated_at = ? WHERE id = ?`,
      status,
      patch.needs_action_since === undefined ? null : patch.needs_action_since,
      patch.expired_at === undefined ? null : patch.expired_at,
      patch.snoozed_until === undefined ? null : patch.snoozed_until,
      patch.version,
      now,
      todoId
    );
    this.addEvent(todoId, `status.${status}`, payload);
    return this.get(todoId);
  }

  /** 完成：只能由明确操作触发，不再依赖"看起来解决了"。 */
  complete(todoId) {
    return this.updateStatus(todoId, 'done', { by: 'user' });
  }

  /** 稍后：到点自动回到待处理。 */
  snooze(todoId, { minutes = 60 } = {}) {
    const todo = this.get(todoId);
    if (!todo) throw new Error('事项不存在');
    const until = Date.now() + Math.max(1, Number(minutes) || 60) * 60000;
    this.store.run(
      "UPDATE todos SET status = 'snoozed', snoozed_until = ?, updated_at = ?, version = ? WHERE id = ?",
      until,
      Date.now(),
      Number(todo.version || 1) + 1,
      todoId
    );
    this.addEvent(todoId, 'snooze', { until });
    return this.get(todoId);
  }

  /** 恢复：过期/完成/忽略都可以一键恢复，且不写抑制。 */
  restore(todoId) {
    const now = Date.now();
    const todo = this.get(todoId);
    if (!todo) throw new Error('事项不存在');
    this.store.run(
      `UPDATE todos SET status = 'open', needs_action_since = ?, expired_at = 0, snoozed_until = 0,
         version = ?, updated_at = ? WHERE id = ?`,
      now,
      Number(todo.version || 1) + 1,
      now,
      todoId
    );
    // 单事项忽略只作用于这张卡；恢复时同步清理规则，避免“已恢复但仍显示忽略规则”。
    this.store.run("DELETE FROM todo_suppressions WHERE scope = 'todo' AND scope_value = ?", todoId);
    this.addEvent(todoId, 'restored', { from: todo.status });
    return this.get(todoId);
  }

  /** 忽略：用户明确认为不需要处理，写入抑制表。 */
  dismiss(todoId, { scope = 'todo', keywords = '', days = 7, reason = '误判' } = {}) {
    const todo = this.get(todoId);
    if (!todo) throw new Error('待办不存在');
    const now = Date.now();
    const expiresAt = days > 0 ? now + Number(days) * 24 * 3600 * 1000 : 0;
    const scopeValue = scope === 'conversation' ? todo.conversationId : scope === 'todo' ? todo.id : String(todo.targetId || '');
    const id = randomUUID();
    this.store.run(
      'INSERT INTO todo_suppressions (id, scope, scope_value, keywords, reason, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      scope,
      scopeValue,
      String(keywords || ''),
      String(reason || ''),
      expiresAt,
      now
    );
    this.store.run(
      "UPDATE todos SET status = 'dismissed', updated_at = ?, version = ? WHERE id = ?",
      now,
      Number(todo.version || 1) + 1,
      todoId
    );
    this.addEvent(todoId, 'dismissed', { scope, keywords, days, reason });
    this.store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      randomUUID(),
      'todo.dismiss',
      todoId,
      JSON.stringify({ scope, keywords, days, reason }),
      'ok',
      'user',
      now
    );
    const suppression = this.store.get('SELECT * FROM todo_suppressions WHERE id = ?', id);
    return { todo: this.get(todoId), suppression };
  }

  /** 拆分：把误并入的消息移到新事项，原事项保留事件。 */
  split(todoId, { messageUid, title } = {}) {
    const todo = this.get(todoId);
    if (!todo) throw new Error('事项不存在');
    const message = this.store.get('SELECT * FROM messages WHERE message_uid = ?', messageUid);
    if (!message) throw new Error('来源消息不存在');
    const id = randomUUID();
    const now = Date.now();
    const newTitle = String(title || message.content_text || '拆分事项').slice(0, 60);
    this.store.run(
      `INSERT INTO todos (id, conversation_id, title, summary, project_id, category, priority, status, ask,
         confidence, source_msg_uids, created_at, updated_at, topic_key, responsibility,
         first_source_at, last_activity_at, needs_action_since, analysis_status, version, notification_status,
         last_message_uid, anchor_message_uid, request_index)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 1, ?, ?, ?, 0)`,
      id,
      todo.conversationId,
      newTitle,
      String(message.content_text || '').slice(0, 500),
      todo.project,
      todo.category,
      todo.priority,
      todo.confidence,
      JSON.stringify([messageUid]),
      now,
      now,
      `split:${todoId}:${messageUid}`,
      'direct',
      Number(message.sent_time) || now,
      Number(message.sent_time) || now,
      Number(message.sent_time) || now,
      todo.notificationStatus,
      messageUid,
      messageUid
    );
    this.store.run('UPDATE todo_messages SET todo_id = ? WHERE todo_id = ? AND message_uid = ?', id, todoId, messageUid);
    this.addEvent(todoId, 'split', { messageUid, newTodoId: id });
    this.addEvent(id, 'created', { messageUid, splitFrom: todoId });
    return { todo: this.get(id), source: this.get(todoId) };
  }

  addEvent(todoId, type, payload) {
    this.store.run(
      'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
      randomUUID(),
      todoId,
      type,
      JSON.stringify(payload || {}),
      Date.now()
    );
  }

  /**
   * 关注摘要：没有进主队列的弱信号消息，按会话聚合。
   * 复用消息视图的弱信号筛选，不新增一级页面。
   */
  attention({ days = 3, limit = 40 } = {}) {
    const since = Date.now() - Math.max(1, Number(days) || 3) * 24 * 3600 * 1000;
    const rows = this.store.all(
      `SELECT ma.message_uid AS uid, ma.conversation_id AS conversationId, ma.responsibility AS responsibility,
              ma.error AS reason, m.sender_name AS senderName, m.direction AS direction,
              m.content_text AS text, m.sent_time AS sentTime, c.title AS conversationTitle,
              c.conversation_type AS conversationType
       FROM message_analysis ma
       JOIN messages m ON m.message_uid = ma.message_uid
       LEFT JOIN conversations c ON c.id = ma.conversation_id
       WHERE ma.decision = 'attention' AND m.sent_time > ?
       ORDER BY m.sent_time DESC LIMIT ?`,
      since,
      Math.min(Number(limit) || 40, 200)
    );
    const groups = new Map();
    for (const row of rows) {
      const key = row.conversationId;
      if (!groups.has(key)) {
        groups.set(key, {
          conversationId: key,
          conversationTitle: row.conversationTitle || '',
          conversationType: Number(row.conversationType || 1),
          count: 0,
          lastAt: 0,
          items: []
        });
      }
      const group = groups.get(key);
      group.count += 1;
      group.lastAt = Math.max(group.lastAt, Number(row.sentTime) || 0);
      if (group.items.length < 5) {
        group.items.push({
          uid: row.uid,
          text: String(row.text || '').slice(0, 200),
          senderName: Number(row.direction) === 1 ? '我' : row.senderName || '',
          sentTime: Number(row.sentTime) || 0,
          reason: row.reason || ''
        });
      }
    }
    return [...groups.values()].sort((a, b) => b.lastAt - a.lastAt);
  }

  listSuppressions() {
    const now = Date.now();
    return this.store.all(
      `SELECT s.*, t.title AS todo_title, t.conversation_id AS todo_conversation_id,
              c.title AS conversation_title, c.conversation_type AS conversation_type
       FROM todo_suppressions s
       LEFT JOIN todos t ON s.scope = 'todo' AND s.scope_value = t.id
       LEFT JOIN conversations c ON c.id = COALESCE(t.conversation_id,
         CASE WHEN s.scope = 'conversation' THEN s.scope_value END)
       ORDER BY s.created_at DESC LIMIT 300`
    ).map((row) => {
      const conversationTitle = row.conversation_title || '';
      const targetLabel = row.scope === 'todo' && row.todo_title
        ? row.todo_title + (conversationTitle ? ' · ' + conversationTitle : '')
        : row.scope === 'conversation' && conversationTitle
          ? (Number(row.conversation_type) === 3 ? '群组 · ' : '私聊 · ') + conversationTitle
          : '';
      return {
        id: row.id,
        scope: row.scope,
        scopeValue: row.scope_value,
        targetLabel,
        keywords: row.keywords,
        reason: row.reason,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        active: !row.expires_at || Number(row.expires_at) > now
      };
    });
  }

  deleteSuppression(id) {
    const rule = this.store.get('SELECT * FROM todo_suppressions WHERE id = ?', id);
    if (!rule) return { ok: true, restoredTodoId: '' };
    this.store.run('DELETE FROM todo_suppressions WHERE id = ?', id);
    let restoredTodoId = '';
    if (rule.scope === 'todo' && rule.scope_value) {
      const todo = this.get(rule.scope_value);
      if (todo && todo.status === 'dismissed') {
        this.restore(todo.id);
        restoredTodoId = todo.id;
      }
    }
    return { ok: true, restoredTodoId };
  }

  /** 保留给忽略对话框：判断某会话是否已有生效的抑制规则。 */
  suppressionFor(conversationId) {
    return matchSuppression(this.store.all('SELECT * FROM todo_suppressions'), { conversationId });
  }
}

/** 关键消息优先展示有文字的内容，避免连续图片/文件把页面地址挤出视野。 */
function pickKeyMessages(messages, limit) {
  const texted = messages.filter((message) => {
    const text = String(message.text || '').trim();
    if (text.length < 6) return false;
    return !/^\[(图片|文件|语音|视频|表情|名片)\]/.test(text);
  });
  const selected = texted.length ? texted.slice(-limit) : messages.slice(-limit);
  return selected.sort((a, b) => a.sentTime - b.sentTime);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
