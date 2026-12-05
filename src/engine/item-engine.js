/**
 * 事项引擎（重设计 2026-12-01 第 4 / 5 / 6 / 7 章）。
 *
 * 职责：消费「未分析消息队列」，把一条消息判定为
 *   噪声 / 关注摘要 / 并入事项 / 新建事项 / 已解决 / 等待重试，
 * 并把判定结果以事务写入 todos、todo_messages、todo_events、message_analysis。
 *
 * 与旧扫描的关键差异：
 *   - 不再每轮重扫全部历史；定时器只处理 pending / waiting_retry 队列；
 *   - 每条消息只有一次自动分析终态（message_analysis 主键兜底）；
 *   - 事项身份由「锚点消息 + 请求序号」生成 topic_key，并发重复建卡被唯一索引拦下；
 *   - 免打扰只降提醒，@我/明确指派/私聊仍然建卡；
 *   - 历史消息只记 expired，不写抑制，不影响以后的新事项。
 */
import { randomUUID } from 'node:crypto';
import {
  classifyMessage,
  routeOf,
  historicalGate,
  privateDelayPassed,
  matchSuppression,
  isNoiseMessage,
  looksLikeSupplement,
  isResolutionSignal,
  RESPONSIBILITY
} from './rules.js';
import { resolveProjectForMessage, resolveProjectByPeople } from './project-people.js';

export const GENERATOR_VERSION = 'items-v3';

const ITEM_SYSTEM = `你是开发者的工作助理，正在判断即时通讯里的一条消息该不该变成"我要推进的事项"。
一个事项 = 一件需要我推进的事，不等于一条消息、一轮扫描或一个会话。

判断原则：
1. 只有确实需要我回复或处理的消息才建卡；闲聊、通知、别人之间的讨论一律不建。
2. 同一件事的补充截图、报错、复现步骤、对方追问都属于原事项，用 merge。
3. 只有出现可区分的新责任主题（不同项目/标段、不同模块且无上下文承接）才用 new。
4. 如果候选事项已经覆盖这条消息，必须 merge 并给出该事项 id；禁止编造 id。
5. 消息明显表示"已解决/已处理完"时用 resolved，并给出事项 id。对方说"好了""解决了""可以了""没问题了""搞定""已修复"这类短确认，只要指向某个候选事项，就用 resolved；但"还是不行""没解决""又报错"是否定表达，不是 resolved。
6. 不确定时优先 merge 或 no_action，不要为了多建卡而拆事项。
7. 若输入里 projectLocked 为 true，说明这条消息已按「配置的人员」归属到项目，project 必须原样沿用，禁止改成别的项目或给空字符串。

输出 JSON 数组，每个输入 index 一项，字段：
- index: 输入里的 index（整数，必须唯一，一项输入一项决策）
- decision: "new" | "merge" | "resolved" | "no_action"
- todoId: decision 为 merge / resolved 时必填，只能取候选事项里的 id
- title: decision 为 new 时必填，不超过 20 字的动宾短语
- summary: 不超过 80 字的事实摘要，只写消息里出现的内容
- project: 淮安 / 临沂 / 无锡，无法判断给空字符串
- category: bug/question/requirement/ops/other 之一
- priority: high/normal/low
- topicKey: 事项主题的简短英文或拼音标识（如 upload-error、login-timeout），同主题保持一致
- requestIndex: 一条消息里含多个独立请求时从 0 开始编号，否则 0
- confidence: 0 到 1 的小数
不要编造消息里没有的项目编号、报错内容或人名。`;

export class ItemEngine {
  constructor({ store, config, llm, logger, syncer }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
    this.syncer = syncer;
    this.running = false;
    /** 会话成员键缓存：批量分析时同一会话只扫一次消息。 */
    this.memberCache = new Map();
  }

  // ---------------------------------------------------------------- 队列登记

  /** 把尚未分析的接收消息登记进队列（自己发的消息单独标记，用于推导"等待"）。 */
  enqueue({ limit = 400 } = {}) {
    const now = Date.now();
    const horizonHours = Math.max(
      Number(this.config.historyDirectHours) || 72,
      Number(this.config.historyWeakHours) || 24
    );
    const horizon = now - (horizonHours + 24) * 3600 * 1000;
    const rows = this.store.all(
      `SELECT m.message_uid AS uid, m.conversation_id AS conversationId,
              m.sent_time AS sentTime, m.direction AS direction
       FROM messages m
       WHERE m.sent_time > ?
         AND NOT EXISTS (SELECT 1 FROM message_analysis ma WHERE ma.message_uid = m.message_uid)
       ORDER BY m.sent_time DESC
       LIMIT ?`,
      horizon,
      Math.min(Math.max(Number(limit) || 400, 1), 5000)
    );
    let queued = 0;
    let late = 0;
    this.store.transaction(() => {
      // 迟到入库的历史消息：只记过期，绝不建卡，也不写抑制
      const lateRows = this.store.all(
        `SELECT m.message_uid AS uid, m.conversation_id AS conversationId
         FROM messages m
         WHERE m.synced_at > ? AND m.sent_time <= ? AND m.direction <> 1
           AND NOT EXISTS (SELECT 1 FROM message_analysis ma WHERE ma.message_uid = m.message_uid)
         LIMIT 200`,
        now - 30 * 60 * 1000,
        horizon
      );
      for (const row of lateRows) {
        const changes = this.store.run(
          "INSERT OR IGNORE INTO message_analysis (message_uid, conversation_id, decision, analyzed_at, error, created_at) VALUES (?, ?, 'expired', ?, ?, ?)",
          row.uid,
          row.conversationId,
          now,
          `超过历史窗口（${horizonHours} 小时）的迟到消息`,
          now
        );
        if (changes && Number(changes.changes || 0) > 0) late += 1;
      }
      for (const row of rows) {
        const decision = Number(row.direction) === 1 ? 'self' : 'pending';
        const changes = this.store.run(
          'INSERT OR IGNORE INTO message_analysis (message_uid, conversation_id, decision, created_at) VALUES (?, ?, ?, ?)',
          row.uid,
          row.conversationId,
          decision,
          now
        );
        if (changes && Number(changes.changes || 0) > 0) queued += 1;
      }
    });
    return { queued, late, scanned: rows.length };
  }

  /** 队列统计：面板上要能看出"还有多少没分析"。 */
  queueStats() {
    const now = Date.now();
    const row = this.store.get(
      `SELECT
         SUM(CASE WHEN decision IN ('pending','waiting_retry') THEN 1 ELSE 0 END) AS queued,
         SUM(CASE WHEN decision IN ('pending','waiting_retry') AND next_retry_at <= ? THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN decision = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM message_analysis`,
      now
    );
    return {
      queued: Number((row && row.queued) || 0),
      ready: Number((row && row.ready) || 0),
      failed: Number((row && row.failed) || 0)
    };
  }

  // ---------------------------------------------------------------- 主流程

  /**
   * 处理一轮队列。
   * @param {{limit?: number}} options
   */
  async analyze({ limit = 24, immediate = false } = {}) {
    if (this.running) return { skipped: true, reason: 'already-running' };
    this.running = true;
    const stats = {
      processed: 0,
      created: 0,
      merged: 0,
      resolved: 0,
      waiting: 0,
      attention: 0,
      noise: 0,
      expired: 0,
      retry: 0,
      failed: 0
    };
    try {
      this.applySelfReplies(stats);
      const rows = this.pickQueue(limit, immediate);
      if (!rows.length) return stats;

      const batch = [];
      for (const row of rows) {
        const entry = this.prepare(row, stats, immediate);
        if (entry) batch.push(entry);
      }
      if (batch.length) await this.decide(batch, stats);
      return stats;
    } finally {
      this.running = false;
    }
  }

  pickQueue(limit, immediate = false) {
    const now = Date.now();
    return this.store.all(
      `SELECT ma.message_uid AS uid, ma.conversation_id AS conversationId, ma.attempts AS attempts,
              ma.decision AS decision, ma.next_retry_at AS nextRetryAt,
              m.sender_id AS senderId, m.sender_name AS senderName, m.direction AS direction,
              m.message_type AS type, m.content_text AS text, m.sent_time AS sentTime,
              m.mentioned_ids AS mentionedIds, m.mentioned_all AS mentionedAll, m.refer_user_id AS referUserId
       FROM message_analysis ma
       JOIN messages m ON m.message_uid = ma.message_uid
       WHERE ma.decision IN ('pending','waiting_retry')
         AND (ma.next_retry_at <= ? OR (? = 1 AND ma.decision = 'pending'))
       ORDER BY m.sent_time ASC
       LIMIT ?`,
      now,
      immediate ? 1 : 0,
      Math.min(Math.max(Number(limit) || 24, 1), 80)
    );
  }

  /** 规则预判：噪声、时效、抑制、路由都在这里决定，只有要入队的才问模型。 */
  prepare(row, stats, immediate = false) {
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', row.conversationId);
    if (!conversation) {
      this.recordDecision(row.uid, { decision: 'noise', responsibility: RESPONSIBILITY.noise, error: '会话不存在' });
      stats.noise += 1;
      return null;
    }
    const message = {
      uid: row.uid,
      conversationId: row.conversationId,
      senderId: row.senderId,
      senderName: row.senderName,
      direction: Number(row.direction),
      type: row.type,
      text: row.text,
      sentTime: Number(row.sentTime),
      mentioned: {
        userIds: String(row.mentionedIds || '').split(',').filter(Boolean),
        all: Number(row.mentionedAll) === 1
      },
      referUserId: row.referUserId || ''
    };

    if (Number(message.direction) === 1) {
      this.recordDecision(row.uid, { decision: 'self' });
      return null;
    }
    if (isNoiseMessage(message.text, message.type)) {
      this.recordDecision(row.uid, { decision: 'noise', responsibility: RESPONSIBILITY.noise, error: '' });
      stats.noise += 1;
      return null;
    }

    // 项目归属：项目配置的人员优先（配置即事实），其次文本关键词；模型只在两者都没命中时补充判断
    const resolved = resolveProjectForMessage({
      projects: this.config.projects,
      conversation,
      message,
      store: this.store,
      cache: this.memberCache,
      byMember: this.config.projectByMember !== false
    });
    const context = {
      myUserId: this.syncer ? this.syncer.myUserId() : '',
      selfNames: this.selfNames(),
      project: resolved ? resolved.project : null,
      laterMessages: this.laterMessages(message),
      now: Date.now()
    };
    const classified = classifyMessage({ message, conversation, context });

    // 抑制表：用户明确说过不要处理
    const suppressed = matchSuppression(this.store.all('SELECT * FROM todo_suppressions'), {
      conversationId: conversation.id,
      title: conversation.title,
      text: message.text,
      senderId: message.senderId
    });
    if (suppressed) {
      this.recordDecision(row.uid, {
        decision: 'suppressed',
        responsibility: classified.level,
        error: `命中忽略规则（${suppressed.scope}）`
      });
      return null;
    }

    // 私聊时序：刚收到不打断；手动「分析新消息」属于用户主动要求，立即处理
    if (!immediate && classified.level === RESPONSIBILITY.direct && Number(conversation.conversation_type) === 1) {
      const delay = privateDelayPassed({ conversation, message, now: Date.now(), config: this.config });
      if (!delay.passed) {
        const nextRetry = message.sentTime + delay.need * 60000;
        this.store.run(
          "UPDATE message_analysis SET decision = 'pending', next_retry_at = ?, responsibility = ? WHERE message_uid = ?",
          nextRetry,
          classified.level,
          row.uid
        );
        return null;
      }
    }

    // 历史时效：迟到消息只记过期，不进主队列
    const gate = historicalGate({ sentTime: message.sentTime, level: classified.level, now: Date.now(), config: this.config });
    if (gate.stale) {
      this.recordDecision(row.uid, {
        decision: 'expired',
        responsibility: classified.level,
        error: `超过 ${gate.hours} 小时历史窗口（${gate.ageHours} 小时前）`
      });
      stats.expired += 1;
      return null;
    }

    const activeItems = this.store.all(
      "SELECT id, title, summary, status FROM todos WHERE conversation_id = ? AND status IN ('open','waiting') AND merged_into IS NULL ORDER BY last_activity_at DESC LIMIT 5",
      conversation.id
    );
    let route = routeOf({
      level: classified.level,
      quiet: classified.quiet,
      unresponded: classified.unresponded,
      projectMatched: Boolean(context.project)
    });

    // 同一事项的补充消息（截图/报错/复现/页面地址）要能更新原卡，而不是当讨论丢掉。
    // 只在同会话已有活跃事项时这么做，避免把普通闲聊送进模型。
    if (!route.toQueue && classified.level !== RESPONSIBILITY.noise && activeItems.length && looksLikeSupplement(message.text)) {
      route = {
        toQueue: true,
        toAttention: false,
        priority: 'low',
        reason: '疑似同一事项的补充消息，交给模型判断合并'
      };
    }

    // 解决确认信号（2026-12-03 P1）：对方说"好了/解决了"往往很短，群里不 @我 时会被
    // 路由判为无需处理而漏判。有活跃事项时强制送模型做 merge/resolved 判定。
    if (!route.toQueue && classified.level !== RESPONSIBILITY.noise && activeItems.length && isResolutionSignal(message.text)) {
      route = {
        toQueue: true,
        toAttention: false,
        priority: 'low',
        reason: '疑似问题已解决的确认消息，交给模型判断是否收尾'
      };
    }

    if (!route.toQueue) {
      this.recordDecision(row.uid, {
        decision: route.toAttention ? 'attention' : 'no_action',
        responsibility: classified.level,
        error: route.reason
      });
      if (route.toAttention) stats.attention += 1;
      return null;
    }

    return {
      row,
      message,
      conversation,
      classified,
      route,
      project: context.project,
      projectSource: resolved ? resolved.source : '',
      projectMember: resolved ? String(resolved.memberLabel || '') : '',
      projectDetail: resolved ? String(resolved.detail || '') : '',
      candidates: activeItems,
      contextMessages: this.contextMessages(conversation.id, message.sentTime)
    };
  }

  /** 我发过消息 → 同会话当前推进中的事项进入「等待」。 */
  applySelfReplies(stats) {
    const rows = this.store.all(
      `SELECT ma.message_uid AS uid, ma.conversation_id AS conversationId,
              m.sent_time AS sentTime
       FROM message_analysis ma
       JOIN messages m ON m.message_uid = ma.message_uid
       WHERE ma.decision = 'self' AND m.sent_time > ?
       ORDER BY m.sent_time ASC
       LIMIT 200`,
      Date.now() - 7 * 24 * 3600 * 1000
    );
    for (const row of rows) {
      const todo = this.store.get(
        `SELECT * FROM todos
         WHERE conversation_id = ? AND status = 'open' AND merged_into IS NULL
           AND last_activity_at <= ?
         ORDER BY last_activity_at DESC LIMIT 1`,
        row.conversationId,
        Number(row.sentTime)
      );
      if (todo) {
        this.updateTodo(todo.id, {
          status: 'waiting',
          needs_action_since: 0,
          last_activity_at: Math.max(Number(todo.last_activity_at) || 0, Number(row.sentTime) || 0)
        });
        this.addEvent(todo.id, 'replied', { messageUid: row.uid, at: row.sentTime, source: 'im' });
        this.linkMessage(todo.id, row.uid, 'reply', row.sentTime);
        stats.waiting += 1;
      }
      this.recordDecision(row.uid, { decision: 'self' });
    }
  }

  // ---------------------------------------------------------------- 模型决策

  async decide(batch, stats) {
    const payload = batch.map((entry, index) => ({
      index,
      conversation: entry.conversation.title,
      type: Number(entry.conversation.conversation_type) === 1 ? '私聊' : '群聊',
      quiet: entry.classified.quiet ? '免打扰' : '正常提醒',
      responsibility: entry.classified.level,
      responsibilityReason: entry.classified.reason,
      unresponded: entry.classified.unresponded,
      project: entry.project ? entry.project.name : '',
      projectLocked: entry.projectSource === 'member',
      projectDetail: entry.projectSource === 'member'
        ? `${entry.project.id}（按人员 ${entry.projectMember || entry.projectDetail}）`
        : entry.project ? `${entry.project.id}（${entry.projectDetail || 'text'}）` : '',
      candidates: entry.candidates.map((item) => ({
        id: item.id,
        title: item.title,
        summary: item.summary,
        status: item.status,
        lastActivityAt: item.last_activity_at
      })),
      message: {
        from: entry.message.senderName || entry.message.senderId,
        time: entry.message.sentTime,
        text: String(entry.message.text || '').slice(0, 300)
      },
      context: entry.contextMessages.map((item) => ({
        from: Number(item.direction) === 1 ? '我' : item.sender_name || item.sender_id,
        time: item.sent_time,
        text: String(item.text || '').slice(0, 200)
      }))
    }));

    let results = [];
    try {
      const prompt = `下面每条都是需要我处理的即时通讯消息。请逐条判断并输出 JSON 数组，必须为每个 index 输出且只输出一项：\n\n${JSON.stringify(payload, null, 2)}`;
      const parsed = await this.llm.completeJson({ system: ITEM_SYSTEM, prompt, maxTokens: 6000 });
      results = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.items) ? parsed.items : [];
      if (!results.length) throw new Error('模型没有返回数组');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`事项决策失败，按责任级别兜底：${message}`);
      for (const entry of batch) {
        this.fallback(entry, message, stats);
      }
      return;
    }

    // 一项输入一项决策：重复 index 只认第一条，缺失的走兜底
    const seen = new Map();
    for (const result of results) {
      const index = Number(result && result.index);
      if (!Number.isInteger(index) || index < 0 || index >= batch.length) continue;
      if (seen.has(index)) continue;
      seen.set(index, result);
    }
    for (let index = 0; index < batch.length; index += 1) {
      const entry = batch[index];
      const result = seen.get(index);
      if (!result) {
        this.fallback(entry, '模型没有为这条消息给出决策', stats);
        continue;
      }
      try {
        this.apply(entry, result, stats);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`写入事项失败：${message}`);
        this.retryLater(entry, message, stats);
      }
    }
  }

  apply(entry, result, stats) {
    const decision = String(result.decision || 'no_action');
    const confidence = Number(result.confidence || 0.5);
    const candidates = entry.candidates || [];
    const candidate = result.todoId ? candidates.find((item) => item.id === String(result.todoId)) : null;

    if (decision === 'merge' || decision === 'resolved') {
      if (!candidate) {
        // 模型给了不存在的 id：绝不新建，先记为待重试
        this.retryLater(entry, '模型给出的事项 id 不在候选里', stats);
        return;
      }
      if (decision === 'resolved') {
        this.resolveTodo(candidate, entry, result);
        stats.resolved += 1;
        this.recordDecision(entry.row.uid, {
          decision: 'resolved',
          todoId: candidate.id,
          responsibility: entry.classified.level,
          decisions_json: result
        });
        stats.processed += 1;
        return;
      }
      this.mergeTodo(candidate, entry, result);
      stats.merged += 1;
      this.recordDecision(entry.row.uid, {
        decision: 'merged',
        todoId: candidate.id,
        responsibility: entry.classified.level,
        decisions_json: result
      });
      stats.processed += 1;
      return;
    }

    if (decision === 'new') {
      // 数据库兜底：同一条消息已归属活跃事项时，改走合并
      const owner = this.activeOwner(entry.row.uid);
      if (owner) {
        const existing = this.store.get('SELECT * FROM todos WHERE id = ?', owner);
        if (existing) {
          this.mergeTodo(existing, entry, result);
          stats.merged += 1;
          this.recordDecision(entry.row.uid, { decision: 'merged', todoId: existing.id, decisions_json: result });
          stats.processed += 1;
          return;
        }
      }
      const created = this.createTodo(entry, result, confidence);
      if (!created.id) {
        this.retryLater(entry, '同主题已有活跃事项，等待人工分诊', stats);
        return;
      }
      stats.created += 1;
      this.recordDecision(entry.row.uid, {
        decision: 'created',
        todoId: created.id,
        responsibility: entry.classified.level,
        decisions_json: result
      });
      stats.processed += 1;
      return;
    }

    // no_action：低置信或模型认为不需要处理
    this.recordDecision(entry.row.uid, {
      decision: 'no_action',
      responsibility: entry.classified.level,
      decisions_json: result
    });
    stats.processed += 1;
  }

  /** 模型不可用：直接找我的走规则兜底卡，其余等待重试（绝不批量造卡）。 */
  fallback(entry, reason, stats) {
    if (entry.classified.level === RESPONSIBILITY.direct) {
      const created = this.createTodo(entry, {
        decision: 'new',
        title: String(entry.message.text || '').replace(/\s+/g, ' ').slice(0, 20) || '待处理消息',
        summary: String(entry.message.text || '').slice(0, 120),
        project: entry.project ? entry.project.id : '',
        category: 'other',
        priority: 'normal',
        topicKey: '',
        requestIndex: 0,
        confidence: 0.4
      }, 0.4, { degraded: true });
      if (created.id) {
        stats.created += 1;
        this.recordDecision(entry.row.uid, {
          decision: 'created',
          todoId: created.id,
          responsibility: entry.classified.level,
          error: `模型不可用，规则兜底：${reason}`
        });
        stats.processed += 1;
        return;
      }
    }
    this.retryLater(entry, reason, stats);
  }

  retryLater(entry, reason, stats) {
    const attempts = Number(entry.row.attempts || 0) + 1;
    const backoff = Math.min(2 ** attempts * 2, 120) * 60 * 1000;
    const decision = attempts >= 5 ? 'failed' : 'waiting_retry';
    this.store.run(
      `UPDATE message_analysis
       SET decision = ?, attempts = ?, next_retry_at = ?, error = ?, responsibility = ?, analyzed_at = ?
       WHERE message_uid = ?`,
      decision,
      attempts,
      Date.now() + backoff,
      String(reason).slice(0, 500),
      entry.classified.level,
      Date.now(),
      entry.row.uid
    );
    if (decision === 'failed') stats.failed += 1;
    else stats.retry += 1;
  }

  // ---------------------------------------------------------------- 事项写入

  createTodo(entry, result, confidence, options = {}) {
    const conversation = entry.conversation;
    const message = entry.message;
    const requestIndex = Number(result.requestIndex || 0);
    const topicKey = `a:${message.uid}:${requestIndex}`;
    const id = randomUUID();
    const now = Date.now();
    // 人员归属的项目是配置事实，模型不得覆盖；否则才用模型给的项目，再退回文本匹配
    const lockedProjectId = entry.projectSource === 'member' && entry.project ? entry.project.id : '';
    const projectId = lockedProjectId || String(result.project || (entry.project ? entry.project.id : '') || '');
    const projectSource = lockedProjectId ? 'member' : String(result.project || '').trim() ? 'model' : entry.project ? 'text' : '';
    const projectMember = lockedProjectId ? String(entry.projectMember || '') : '';
    try {
      this.store.run(
        `INSERT INTO todos (id, conversation_id, title, summary, project_id, category, priority, status, ask,
           confidence, source_msg_uids, created_at, updated_at, due_at,
           topic_key, responsibility, first_source_at, last_activity_at, needs_action_since,
           snoozed_until, expired_at, analysis_status, version, notification_status,
           last_message_uid, anchor_message_uid, request_index, project_source, project_member)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, NULL,
           ?, ?, ?, ?, ?, 0, 0, 'idle', 1, ?, ?, ?, ?, ?, ?)`,
        id,
        conversation.id,
        String(result.title || message.text || '待处理事项').slice(0, 60),
        String(result.summary || message.text || '').slice(0, 500),
        projectId,
        String(result.category || 'other'),
        normalizePriority(result.priority, entry.route.priority),
        String(result.ask || ''),
        Number(confidence || 0.5),
        JSON.stringify([message.uid]),
        now,
        now,
        topicKey,
        entry.classified.level,
        Number(message.sentTime) || now,
        Number(message.sentTime) || now,
        Number(message.sentTime) || now,
        Number(conversation.notification_status || 0) ? 1 : 0,
        message.uid,
        message.uid,
        requestIndex,
        projectSource,
        projectMember
      );
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/UNIQUE|constraint/i.test(text)) {
        const existing = this.store.get(
          "SELECT id FROM todos WHERE conversation_id = ? AND topic_key = ? AND status IN ('open','waiting')",
          conversation.id,
          topicKey
        );
        return { id: '', merged: true, existingId: existing ? existing.id : '' };
      }
      throw error;
    }
    this.linkMessage(id, message.uid, 'source', message.sentTime);
    this.linkContextMessages(id, entry, message);
    this.addEvent(id, 'created', {
      messageUid: message.uid,
      responsibility: entry.classified.level,
      quiet: entry.classified.quiet,
      degraded: Boolean(options.degraded),
      generatorVersion: GENERATOR_VERSION,
      project: projectId,
      projectSource,
      projectMember
    });
    return { id, merged: false };
  }

  mergeTodo(todo, entry, result) {
    const message = entry.message;
    const now = Date.now();
    const patch = {
      last_activity_at: Math.max(Number(todo.last_activity_at) || 0, Number(message.sentTime) || now),
      last_message_uid: message.uid,
      version: (Number(todo.version) || 1) + 1
    };
    if (todo.status === 'waiting' || todo.status === 'expired') {
      patch.status = 'open';
      patch.needs_action_since = Number(todo.needs_action_since) || Number(message.sentTime) || now;
      patch.expired_at = 0;
    }
    if (!Number(todo.needs_action_since)) patch.needs_action_since = Number(message.sentTime) || now;
    // 人员归属是配置事实：可以把文本/模型判错的项目纠正过来；已经是按人员归属的不再覆盖
    const lockedProject = entry.projectSource === 'member' && entry.project ? entry.project : null;
    if (lockedProject) {
      if (todo.project_id !== lockedProject.id && String(todo.project_source || '') !== 'member') {
        patch.project_id = lockedProject.id;
        patch.project_source = 'member';
        patch.project_member = String(entry.projectMember || '');
      }
    } else if (!todo.project_id && result.project) {
      patch.project_id = String(result.project);
      patch.project_source = 'model';
    }
    this.updateTodo(todo.id, patch);
    this.linkMessage(todo.id, message.uid, 'supplement', message.sentTime);
    this.linkContextMessages(todo.id, entry, message);
    this.addEvent(todo.id, 'updated', {
      messageUid: message.uid,
      relation: 'supplement',
      confidence: Number(result.confidence || 0.5),
      project: patch.project_id || todo.project_id || '',
      projectSource: patch.project_source || String(todo.project_source || '')
    });
    // 排查闭环钩子：对方在"等待回复"期间发来的消息，防抖后自动续轮
    if (this.investigator && Number(message.direction) !== 1) {
      try {
        this.investigator.scheduleReplyCheck(todo.id, message);
      } catch (error) {
        this.logger.warn(`排查续轮调度失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return todo.id;
  }

  resolveTodo(todo, entry, result) {
    const message = entry.message;
    this.updateTodo(todo.id, {
      status: 'done',
      needs_action_since: 0,
      last_activity_at: Math.max(Number(todo.last_activity_at) || 0, Number(message.sentTime) || 0),
      version: (Number(todo.version) || 1) + 1
    });
    this.linkMessage(todo.id, message.uid, 'resolve', message.sentTime);
    this.addEvent(todo.id, 'resolved', {
      messageUid: message.uid,
      summary: String(result.summary || '').slice(0, 200)
    });
    // 排查闭环钩子：事项已解决，排查会话同步收尾
    if (this.investigator) {
      try {
        this.investigator.concludeByResolution(todo.id, String(result.summary || ''));
      } catch (error) {
        this.logger.warn(`排查收尾失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** 直接改字段的小工具：status / needs_action_since 等状态迁移统一走这里。 */
  updateTodo(todoId, patch) {
    const fields = [];
    const params = [];
    for (const [key, value] of Object.entries(patch)) {
      fields.push(`${key} = ?`);
      params.push(value);
    }
    if (!fields.length) return;
    fields.push('updated_at = ?');
    params.push(Date.now());
    params.push(todoId);
    this.store.run(`UPDATE todos SET ${fields.join(', ')} WHERE id = ?`, ...params);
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

  /** 把触发消息之前的同会话记录挂到事项，供详情和草稿使用；不增加来源消息计数。 */
  linkContextMessages(todoId, entry, anchorMessage) {
    const anchorTime = Number(anchorMessage.sentTime) || 0;
    for (const context of entry.contextMessages || []) {
      const uid = context.message_uid;
      if (!uid || uid === anchorMessage.uid) continue;
      if (Number(context.sent_time) > anchorTime) continue;
      this.linkMessage(todoId, uid, 'context', context.sent_time, { preserveExisting: true });
    }
  }

  /**
   * 按人员配置纠正存量事项的项目归属（幂等）。
   *
   * 用户刚给项目配好 members 时，历史事项的项目还是按文本/模型判的；
   * 这里只处理活跃事项，人员能判定就改成 member 归属并留一条事件，
   * 不动 version（避免无谓地让已有草稿失效），也不动 updated_at（不改变列表排序）。
   */
  backfillProjectByPeople({ limit = 500 } = {}) {
    if (this.config.projectByMember === false) return { scanned: 0, updated: 0 };
    const rows = this.store.all(
      `SELECT id, conversation_id, project_id, project_source, project_member FROM todos
       WHERE merged_into IS NULL AND status IN ('open','waiting','snoozed','expired')
       ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC LIMIT ?`,
      Math.min(Math.max(Number(limit) || 500, 1), 2000)
    );
    let scanned = 0;
    let updated = 0;
    for (const row of rows) {
      const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', row.conversation_id);
      if (!conversation) continue;
      scanned += 1;
      const people = resolveProjectByPeople({
        projects: this.config.projects,
        conversation,
        message: null,
        store: this.store,
        cache: this.memberCache
      });
      if (!people) continue;
      const nextMember = String(people.memberLabel || '');
      const same = row.project_id === people.project.id
        && String(row.project_source || '') === 'member'
        && String(row.project_member || '') === nextMember;
      if (same) continue;
      this.store.run(
        'UPDATE todos SET project_id = ?, project_source = ?, project_member = ? WHERE id = ?',
        people.project.id,
        'member',
        nextMember,
        row.id
      );
      this.addEvent(row.id, 'project.reassigned', {
        from: row.project_id || '',
        fromSource: String(row.project_source || ''),
        to: people.project.id,
        member: nextMember,
        detail: people.detail || ''
      });
      updated += 1;
    }
    return { scanned, updated };
  }

  /** 旧事项缺少上下文时，按最后一条消息向前补 12 条；幂等，可安全重复执行。 */
  backfillContext({ limit = 300 } = {}) {
    const todos = this.store.all(
      `SELECT t.id AS id, t.conversation_id AS conversationId,
              COALESCE(NULLIF(t.last_message_uid, ''), t.anchor_message_uid) AS anchorUid
       FROM todos t
       WHERE t.status IN ('open','waiting') AND t.merged_into IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM todo_messages tm WHERE tm.todo_id = t.id AND tm.relation = 'context'
         )
       ORDER BY COALESCE(t.last_activity_at, t.updated_at, t.created_at) DESC
       LIMIT ?`
      , Math.min(Math.max(Number(limit) || 300, 1), 1000)
    );
    let linked = 0;
    let repaired = 0;
    for (const todo of todos) {
      if (!todo.anchorUid) continue;
      const anchor = this.store.get(
        'SELECT sent_time AS sentTime FROM messages WHERE message_uid = ? AND conversation_id = ?',
        todo.anchorUid,
        todo.conversationId
      );
      if (!anchor) continue;
      const contexts = this.store.all(
        `SELECT message_uid AS uid, sent_time AS sentTime FROM messages
         WHERE conversation_id = ? AND sent_time < ?
         ORDER BY sent_time DESC LIMIT 12`,
        todo.conversationId,
        Number(anchor.sentTime) || 0
      ).reverse();
      let count = 0;
      for (const context of contexts) {
        if (this.linkMessage(todo.id, context.uid, 'context', context.sentTime, { preserveExisting: true })) count += 1;
      }
      if (count) {
        linked += count;
        repaired += 1;
        this.addEvent(todo.id, 'context.backfilled', { count });
      }
    }
    return { todos: todos.length, repaired, linked };
  }

  /** 一条消息最多归属一张活跃事项（多请求拆分靠 request_index）。 */
  linkMessage(todoId, messageUid, relation, sentTime, options = {}) {
    if (!messageUid) return false;
    const owner = this.activeOwner(messageUid);
    if (owner && owner !== todoId) {
      this.addEvent(todoId, 'message.skipped', { messageUid, owner, reason: '消息已归属其他活跃事项' });
      return false;
    }
    const conflict = options.preserveExisting
      ? 'DO NOTHING'
      : 'DO UPDATE SET relation = excluded.relation';
    const result = this.store.run(
      `INSERT INTO todo_messages (todo_id, message_uid, relation, sent_time, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(todo_id, message_uid) ${conflict}`,
      todoId,
      messageUid,
      relation,
      Number(sentTime) || Date.now(),
      Date.now()
    );
    return Boolean(result && Number(result.changes || 0) > 0);
  }

  activeOwner(messageUid) {
    const row = this.store.get(
      `SELECT tm.todo_id AS todoId
       FROM todo_messages tm JOIN todos t ON t.id = tm.todo_id
       WHERE tm.message_uid = ? AND t.status IN ('open','waiting') AND t.merged_into IS NULL
       LIMIT 1`,
      messageUid
    );
    return row ? row.todo_id : '';
  }

  recordDecision(messageUid, fields) {
    const current = this.store.get('SELECT attempts FROM message_analysis WHERE message_uid = ?', messageUid);
    const attempts = current ? Number(current.attempts || 0) : 0;
    this.store.run(
      `UPDATE message_analysis
       SET decision = ?, todo_id = ?, decisions_json = ?, responsibility = ?,
           attempts = ?, next_retry_at = 0, analyzed_at = ?, error = ?, generator_version = ?
       WHERE message_uid = ?`,
      String(fields.decision || 'no_action'),
      fields.todoId || null,
      JSON.stringify(fields.decisions_json || {}),
      String(fields.responsibility || ''),
      attempts,
      Date.now(),
      String(fields.error || '').slice(0, 500),
      GENERATOR_VERSION,
      messageUid
    );
  }

  // ---------------------------------------------------------------- 上下文

  selfNames() {
    const names = new Set();
    const saved = this.store.get("SELECT value FROM settings WHERE key = 'selfName'");
    if (saved && saved.value) names.add(saved.value);
    const myUserId = this.syncer ? this.syncer.myUserId() : '';
    if (myUserId) {
      const profile = this.store.get('SELECT name FROM profiles WHERE target_id = ?', myUserId);
      if (profile && profile.name) names.add(profile.name);
    }
    return [...names].filter(Boolean);
  }

  laterMessages(message) {
    return this.store.all(
      `SELECT message_uid AS uid, sender_id AS senderId, sender_name AS senderName, direction,
              content_text AS text, sent_time AS sentTime
       FROM messages
       WHERE conversation_id = ? AND sent_time > ?
       ORDER BY sent_time ASC LIMIT 12`,
      message.conversationId,
      Number(message.sentTime) || 0
    );
  }

  /** 取触发消息之前 12 条、之后 3 条，既保留页面地址等前文，又避免塞入整段群历史。 */
  contextMessages(conversationId, sentTime) {
    const before = this.store.all(
      `SELECT message_uid, sender_name, sender_id, direction, content_text AS text, sent_time
       FROM messages WHERE conversation_id = ? AND sent_time <= ?
       ORDER BY sent_time DESC LIMIT 12`,
      conversationId,
      Number(sentTime) || 0
    );
    const after = this.store.all(
      `SELECT sender_name, sender_id, direction, content_text AS text, sent_time
       FROM messages WHERE conversation_id = ? AND sent_time > ?
       ORDER BY sent_time ASC LIMIT 3`,
      conversationId,
      Number(sentTime) || 0
    );
    return [...before.reverse(), ...after];
  }

  candidatesOf(conversationId) {
    return this.store.all(
      `SELECT id, title, summary, topic_key, status, needs_action_since, last_activity_at
       FROM todos
       WHERE conversation_id = ? AND status IN ('open','waiting','expired') AND merged_into IS NULL
       ORDER BY last_activity_at DESC LIMIT 5`,
      conversationId
    );
  }

  // ---------------------------------------------------------------- 过期

  /** 无活动事项自动过期：置顶、有截止时间、稍后中的不动。 */
  expire({ now = Date.now() } = {}) {
    const days = Number(this.config.idleExpireDays) || 7;
    const cutoff = now - days * 24 * 3600 * 1000;
    const rows = this.store.all(
      `SELECT id, status, last_activity_at FROM todos
       WHERE status IN ('open','waiting') AND merged_into IS NULL
         AND COALESCE(last_activity_at, updated_at, created_at, 0) < ?
         AND (due_at IS NULL OR due_at = 0)
         AND COALESCE(snoozed_until, 0) = 0
         AND COALESCE(is_pinned, 0) = 0
         AND COALESCE(expired_at, 0) = 0`,
      cutoff
    );
    for (const row of rows) {
      this.updateTodo(row.id, { status: 'expired', expired_at: now });
      this.addEvent(row.id, 'expired', { from: row.status, idleDays: days });
    }
    return { expired: rows.length };
  }
}

function normalizePriority(value, fallback) {
  const text = String(value || '').toLowerCase();
  if (text === 'high' || text === 'normal' || text === 'low') return text;
  return fallback || 'normal';
}
