/**
 * 待办引擎（需求文档 6.4 / 6.5）。
 *
 * 流程：规则粗筛 → 查抑制表 → LLM 精炼 → 落库 todos。
 * 抑制命中直接丢弃，不进入 LLM（省成本，也保证忽略后不再打扰）。
 */
import { randomUUID } from 'node:crypto';
import { screenConversation, matchSuppression, isSystemSender } from './rules.js';

const REFINE_SYSTEM = `你是开发者的工作助理，负责把即时通讯里的消息整理成"我该做什么"的待办。
判断标准：只有确实需要我回复或处理的消息才算待办；闲聊、通知、别人之间的讨论一律不算。
输出 JSON 数组，每项字段：
- actionable: 布尔，是否值得生成待办
- title: 不超过 20 字的动宾短语
- summary: 不超过 80 字的事实摘要，只写消息里出现的内容，不推测
- project: 项目名（淮安/临沂/无锡），无法判断给空字符串
- category: bug/question/requirement/ops/other 之一
- priority: high/normal/low
- ask: 如果要追问，最该补充的一条信息（一句话，问句）
- confidence: 0 到 1 的小数，表示这条判断的把握
不要编造消息里没有的项目编号、报错内容或人名。`;

export class TodoEngine {
  constructor({ store, config, llm, logger, syncer }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
    this.syncer = syncer;
    this.running = false;
  }

  /** 扫描一轮待办。 */
  async scan({ force = false } = {}) {
    if (this.running) return { skipped: true, reason: 'already-running' };
    this.running = true;
    const runId = randomUUID();
    const startedAt = Date.now();
    let candidates = 0;
    let created = 0;
    const errors = [];
    try {
      const myUserId = this.syncer ? this.syncer.myUserId() : '';
      const selfNames = this.selfNames(myUserId);
      const suppressions = this.store.all('SELECT * FROM todo_suppressions');
      const conversations = this.store.all(
        `SELECT * FROM conversations
         WHERE conversation_type IN (1, 3) AND last_msg_time > ?
         ORDER BY last_msg_time DESC LIMIT 200`,
        Date.now() - 14 * 24 * 3600 * 1000
      );

      const screened = [];
      for (const conversation of conversations) {
        const messages = this.store.all(
          `SELECT message_uid AS uid, sender_id AS senderId, sender_name AS senderName, direction,
                  message_type AS type, content_text AS text, sent_time AS sentTime
           FROM messages WHERE conversation_id = ? ORDER BY sent_time DESC LIMIT 30`,
          conversation.id
        );
        const hit = screenConversation({
          conversation: {
            id: conversation.id,
            title: conversation.title,
            conversationType: conversation.conversation_type,
            unread: conversation.unread
          },
          messages,
          context: { myUserId, selfNames, now: Date.now() }
        });
        if (!hit) continue;
        if (isSystemSender(hit.lastMessage.senderId, hit.lastMessage.senderName)) continue;
        const suppressed = matchSuppression(suppressions, {
          conversationId: conversation.id,
          title: conversation.title,
          text: hit.lastMessage.text,
          senderId: hit.lastMessage.senderId
        });
        if (suppressed) continue;
        // 同一会话 2 小时内已有未完成待办则不再生成
        if (!force) {
          const existing = this.store.get(
            `SELECT id FROM todos WHERE conversation_id = ? AND status IN ('new','in_progress','follow_up')
             AND created_at > ?`,
            conversation.id,
            Date.now() - 2 * 3600 * 1000
          );
          if (existing) continue;
        }
        candidates += 1;
        screened.push({ conversation, hit });
      }

      if (screened.length) {
        created = await this.refine(screened, runId, errors);
      }

      this.store.run(
        'INSERT INTO scan_runs (id, started_at, finished_at, candidates, created, errors) VALUES (?, ?, ?, ?, ?, ?)',
        runId,
        startedAt,
        Date.now(),
        candidates,
        created,
        errors.join('\n')
      );
      return { runId, candidates, created, errors };
    } finally {
      this.running = false;
    }
  }

  /** 自己在群里的显示名（用于识别「@我」），来自 settings/selfName 或同步时写入的 profiles。 */
  selfNames(myUserId) {
    const names = new Set();
    if (!myUserId) return [];
    const saved = this.store.get("SELECT value FROM settings WHERE key = 'selfName'");
    if (saved && saved.value) names.add(saved.value);
    const profile = this.store.get('SELECT name FROM profiles WHERE target_id = ?', myUserId);
    if (profile && profile.name) names.add(profile.name);
    return [...names].filter(Boolean);
  }

  /** LLM 精炼：分批提交候选，解析结果并落库。 */
  async refine(screened, runId, errors) {
    let created = 0;
    const batchSize = Number(this.config.llmBatchSize || 20);
    for (let start = 0; start < screened.length; start += batchSize) {
      const batch = screened.slice(start, start + batchSize);
      let results = [];
      try {
        results = await this.refineBatch(batch);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        // 模型不可用时退化为「只记规则命中的待办」，不丢候选
        results = batch.map((item, index) => ({
          actionable: true,
          title: titleOf(item.hit.lastMessage.text, item.conversation.title),
          summary: item.hit.lastMessage.text.slice(0, 80),
          project: '',
          category: 'other',
          priority: item.hit.rule === 'R2' ? 'high' : 'normal',
          ask: '',
          confidence: 0.4,
          _index: index
        }));
      }
      for (const result of results) {
        // 模型必须回传 index；缺失或越界时丢弃，避免张冠李戴
        const rawIndex = result && result.index !== undefined ? result.index : result && result._index;
        const index = Number(rawIndex);
        if (!Number.isInteger(index) || index < 0 || index >= batch.length) continue;
        const item = batch[index];
        if (!item || result.actionable === false) continue;
        if (Number(result.confidence || 0) < 0.25) continue;
        created += this.insertTodo(item, result, runId);
      }
    }
    return created;
  }

  async refineBatch(batch) {
    const payload = batch.map((item, index) => ({
      index,
      conversation: item.conversation.title,
      type: item.conversation.conversation_type === 1 ? '私聊' : '群聊',
      rule: item.hit.rule,
      messages: item.hit.messages.map((message) => ({
        from: message.direction === 1 ? '我' : message.senderName || message.senderId,
        time: message.sentTime,
        text: String(message.text || '').slice(0, 300)
      }))
    }));
    const prompt = `下面是从即时通讯里筛出来的候选，请逐条判断并输出 JSON 数组（顺序与输入 index 一致，必须带 index 字段）：\n\n${JSON.stringify(payload, null, 2)}`;
    const parsed = await this.llm.completeJson({ system: REFINE_SYSTEM, prompt, maxTokens: 6000 });
    if (!Array.isArray(parsed)) {
      if (parsed && Array.isArray(parsed.items)) return parsed.items;
      throw new Error('模型没有返回数组');
    }
    return parsed;
  }

  insertTodo(item, result, runId) {
    const conversation = item.conversation;
    const lastMessage = item.hit.lastMessage;
    const existing = this.store.get('SELECT id FROM todos WHERE conversation_id = ? AND title = ?', conversation.id, String(result.title || ''));
    if (existing) return 0;
    const id = randomUUID();
    const now = Date.now();
    this.store.run(
      `INSERT INTO todos (id, conversation_id, title, summary, project_id, category, priority, status, ask,
         confidence, source_msg_uids, created_at, updated_at, due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, NULL)`,
      id,
      conversation.id,
      String(result.title || titleOf(lastMessage.text, conversation.title)).slice(0, 60),
      String(result.summary || lastMessage.text || '').slice(0, 500),
      String(result.project || ''),
      String(result.category || 'other'),
      normalPriority(result.priority),
      String(result.ask || ''),
      Number(result.confidence || 0.5),
      JSON.stringify(item.hit.messages.map((message) => message.uid)),
      now,
      now
    );
    this.store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      randomUUID(),
      'todo.create',
      id,
      JSON.stringify({ rule: item.hit.rule, runId }),
      'ok',
      'system',
      now
    );
    return 1;
  }

  list({ status, priority, project, limit = 200 } = {}) {
    const where = [];
    const params = [];
    if (status && status !== 'all') {
      if (status === 'open') {
        where.push("status IN ('new','in_progress','follow_up','replied')");
      } else {
        where.push('status = ?');
        params.push(status);
      }
    }
    if (priority && priority !== 'all') {
      where.push('priority = ?');
      params.push(priority);
    }
    if (project && project !== 'all') {
      where.push('project_id = ?');
      params.push(project);
    }
    const sql = `SELECT * FROM todos ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at DESC
      LIMIT ?`;
    params.push(Math.min(Number(limit) || 200, 500));
    const rows = this.store.all(sql, ...params);
    return rows.map((row) => this.decorate(row));
  }

  decorate(row) {
    const conversation = this.store.get('SELECT title, conversation_type, target_id FROM conversations WHERE id = ?', row.conversation_id);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      conversationTitle: conversation ? conversation.title : '',
      conversationType: conversation ? conversation.conversation_type : 1,
      targetId: conversation ? conversation.target_id : '',
      title: row.title,
      summary: row.summary,
      project: row.project_id || '',
      category: row.category,
      priority: row.priority,
      status: row.status,
      ask: row.ask,
      confidence: row.confidence,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  updateStatus(todoId, status) {
    this.store.run('UPDATE todos SET status = ?, updated_at = ? WHERE id = ?', status, Date.now(), todoId);
    const row = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    return row ? this.decorate(row) : null;
  }

  get(todoId) {
    const row = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    return row ? this.decorate(row) : null;
  }

  /** 忽略待办：写入抑制表并改状态。 */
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
    this.store.run('UPDATE todos SET status = ?, updated_at = ? WHERE id = ?', 'dismissed', now, todoId);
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

  restore(todoId) {
    const now = Date.now();
    this.store.run("UPDATE todos SET status = 'new', updated_at = ? WHERE id = ?", now, todoId);
    return this.get(todoId);
  }

  listSuppressions() {
    const now = Date.now();
    return this.store.all('SELECT * FROM todo_suppressions ORDER BY created_at DESC LIMIT 300').map((row) => ({
      id: row.id,
      scope: row.scope,
      scopeValue: row.scope_value,
      keywords: row.keywords,
      reason: row.reason,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      active: !row.expires_at || Number(row.expires_at) > now
    }));
  }

  deleteSuppression(id) {
    this.store.run('DELETE FROM todo_suppressions WHERE id = ?', id);
    return { ok: true };
  }
}

function normalPriority(value) {
  const text = String(value || '').toLowerCase();
  if (text === 'high' || text === 'normal' || text === 'low') return text;
  return 'normal';
}

function titleOf(text, fallback) {
  const value = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return String(fallback || '待处理消息').slice(0, 20);
  return value.slice(0, 20);
}
