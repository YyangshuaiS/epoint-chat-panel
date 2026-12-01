/**
 * 发送通道（需求文档 6.7 / 11）。
 *
 * - 人工发送：草稿经用户确认后调用；
 * - 自动追问：仅「命中固定模板 + 频率未超限 + 无敏感词」时由后台调用；
 * - 统一做幂等（idempotencyKey）、限流、审计。
 */
import { randomUUID, createHash } from 'node:crypto';
import { decideAutoSend, composeBody, pickTemplate } from './templates.js';

export class Sender {
  constructor({ bridge, store, config, logger, caseRunner }) {
    this.bridge = bridge;
    this.store = store;
    this.config = config;
    this.logger = logger;
    this.caseRunner = caseRunner;
  }

  /** 客户端是否可用（发送前探测）。 */
  async available() {
    const ping = await this.bridge.ping();
    return ping;
  }

  /**
   * 人工发送草稿。
   *
   * 发送前必须同时校验：目标会话、草稿版本、事项版本、正文长度。
   * 版本不一致时保留人工文本并返回 STALE，由用户核对后显式确认再发，
   * 绝不静默覆盖或静默发送。
   */
  async sendDraft(draftId, { confirm = false, basedOnVersion, acceptStale = false, forceLong = false } = {}) {
    if (!confirm) throw new Error('发送需要人工确认');
    const draft = this.caseRunner.getDraft(draftId);
    if (!draft) throw new Error('草稿不存在');
    const item = this.caseRunner.get(draft.caseId);
    const conversationId = item && item.context ? item.context.conversationId : '';
    const conversation = conversationId
      ? this.store.get('SELECT * FROM conversations WHERE id = ?', conversationId)
      : null;
    if (!conversation) throw new Error('未找到目标会话，无法发送');

    // 目标校验：事项与会话必须一致，避免把回复发错群
    const todo = item && item.todoId ? this.store.get('SELECT * FROM todos WHERE id = ?', item.todoId) : null;
    if (todo && todo.conversation_id && todo.conversation_id !== conversationId) {
      return { ok: false, code: 'TARGET_MISMATCH', message: '事项与目标会话不一致，已阻止发送' };
    }
    // 前端版本校验：防止面板拿着旧文本发送
    if (basedOnVersion !== undefined && basedOnVersion !== null && Number(basedOnVersion) !== Number(draft.version)) {
      return {
        ok: false,
        code: 'STALE_DRAFT',
        message: '草稿已在别处更新，请核对当前内容后再发送',
        draftVersion: Number(draft.version)
      };
    }
    // 事项版本校验：有新消息并入时草稿可能已基于旧上下文
    if (!acceptStale && todo && Number(draft.basedOnVersion) > 0 && Number(draft.basedOnVersion) !== Number(todo.version)) {
      return {
        ok: false,
        code: 'STALE_TODO',
        message: '事项已有新消息，草稿可能基于旧上下文；请重新核对后确认发送',
        todoVersion: Number(todo.version),
        basedOnVersion: Number(draft.basedOnVersion)
      };
    }

    const text = String(draft.replyText || draft.content || '');
    const body = composeBody(text, { markAi: true });
    const limit = draft.mode === 'followup' ? 80 : 200;
    const length = text.trim().length;
    const legacy = draft.mode === 'legacy';
    if (!forceLong && (length > limit || legacy)) {
      return {
        ok: false,
        code: 'TOO_LONG',
        message: legacy
          ? '这是旧版四段式草稿，建议重新生成短回复后再发送'
          : `正文 ${length} 字，超过 ${limit} 字上限；请精简或显式选择"仍然发送"`,
        length,
        limit
      };
    }

    const result = await this.deliver({
      conversationType: conversation.conversation_type,
      targetId: conversation.target_id,
      text: body,
      kind: 'manual',
      refId: `${draftId}:${draft.version}`,
      conversationId
    });
    if (result.ok) this.caseRunner.markDraftSent(draftId, result.messageUId || '');
    return result;
  }

  /**
   * 低风险自动追问：所有条件满足才发送，否则返回拒绝原因。
   */
  async autoFollowup({ conversationId, question, templateId } = {}) {
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', conversationId);
    if (!conversation) return { ok: false, skipped: true, reasons: ['会话不存在'] };
    const templates = this.config.followupTemplates || [];
    const template = templateId
      ? templates.find((entry) => entry.id === templateId) || null
      : pickTemplate(templates, question);
    const state = this.autoState(conversation.id);
    const decision = decideAutoSend({
      conversation: {
        conversationType: conversation.conversation_type,
        targetId: conversation.target_id,
        title: conversation.title
      },
      template,
      config: this.config,
      sensitiveWords: this.config.sensitiveWords || [],
      state
    });
    if (!decision.allowed) {
      this.audit('send.auto.skipped', conversation.id, { template: template ? template.id : '', reasons: decision.reasons }, 'skip');
      return { ok: false, skipped: true, reasons: decision.reasons, template: template ? template.id : '' };
    }

    // 无效期：同一会话 24 小时内就同一模板追问过，且对方没回，就不重复追问
    const repeated = this.store.get(
      `SELECT created_at FROM audit
       WHERE action = 'send.ok' AND result = 'ok'
         AND json_extract(payload, '$.kind') = 'auto'
         AND json_extract(payload, '$.conversationId') = ?
         AND json_extract(payload, '$.template') = ?
         AND created_at > ?
       ORDER BY created_at DESC LIMIT 1`,
      conversation.id,
      template.id,
      Date.now() - 24 * 3600 * 1000
    );
    if (repeated) {
      const reasons = [`24 小时内已就该模板追问过（${new Date(Number(repeated.created_at)).toLocaleString()}），等待对方回复`];
      this.audit('send.auto.skipped', conversation.id, { template: template.id, reasons }, 'skip');
      return { ok: false, skipped: true, reasons, template: template.id };
    }
    const result = await this.deliver({
      conversationType: conversation.conversation_type,
      targetId: conversation.target_id,
      text: composeBody(template.text, { markAi: true }),
      kind: 'auto',
      refId: template.id,
      conversationId: conversation.id
    });
    if (result.ok) this.markAutoSent(conversation.id);
    return { ...result, template: template.id };
  }

  /** 实际投递（幂等 + 限流 + 审计）。 */
  async deliver({ conversationType, targetId, text, kind, refId, conversationId }) {
    const body = String(text || '').trim();
    if (!body) return { ok: false, code: 'EMPTY', message: '正文为空' };
    const hash = createHash('sha1').update(`${conversationType}_${targetId}_${body}`).digest('hex').slice(0, 16);
    const idempotencyKey = `${conversationId || `${conversationType}_${targetId}`}_${hash}`;

    // 60 秒内相同内容视为重复
    const duplicated = this.store.get(
      "SELECT * FROM audit WHERE action = 'send.ok' AND target = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1",
      idempotencyKey,
      Date.now() - 60 * 1000
    );
    if (duplicated) {
      const payload = safeJson(duplicated.payload) || {};
      return { ok: true, duplicate: true, messageUId: payload.messageUId || '', messageId: payload.messageId || 0 };
    }

    // 人工路径：单会话 5 分钟内 ≤3 条；自动路径另有每日上限（在 autoFollowup 里判）
    const recent = this.store.get(
      `SELECT COUNT(*) AS n FROM audit WHERE action IN ('send.ok','send.fail') AND result = 'ok'
       AND json_extract(payload, '$.conversationId') = ? AND created_at > ?`,
      conversationId || '',
      Date.now() - 5 * 60 * 1000
    );
    if (recent && Number(recent.n) >= 3) {
      this.audit('send.rate_limited', idempotencyKey, { kind, conversationId }, 'skip');
      return { ok: false, code: 'RATE_LIMITED', message: '同一会话 5 分钟内发送已达 3 条' };
    }

    try {
      // 标注由 Host 统一追加，客户端侧不再重复追加（markAi:false）
      const finalText = body.includes('本消息由 AI 助手代发') ? body : `${body}\n\n—— 本消息由 AI 助手代发`;
      const response = await this.bridge.sendMessage({
        conversationType: Number(conversationType),
        targetId: String(targetId),
        text: finalText,
        markAi: false,
        idempotencyKey
      });
      if (response && response.ok === false) {
        this.audit('send.fail', idempotencyKey, { kind, conversationId, code: response.code, message: response.message }, 'fail');
        return { ok: false, code: response.code || 'SEND_FAILED', message: response.message || '发送失败' };
      }
      // 客户端回调里可能还取不到 messageUId，回查一次历史补齐（审计需要可回查的 id）
      let messageUid = (response && response.messageUId) || '';
      let messageId = (response && response.messageId) || 0;
      if (!messageUid) {
        try {
          const resolved = await this.resolveSentMessage({ conversationType, targetId, text: body });
          if (resolved) {
            messageUid = resolved.uid;
            messageId = messageId || resolved.messageId;
          }
        } catch {
          /* 回查失败不影响发送结果 */
        }
      }
      this.audit('send.ok', idempotencyKey, {
        kind,
        conversationId,
        messageUId: messageUid,
        messageId,
        template: kind === 'auto' ? refId : undefined
      }, 'ok');
      return {
        ok: true,
        messageUId: messageUid,
        messageId,
        sentTime: (response && response.sentTime) || Date.now()
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.audit('send.fail', idempotencyKey, { kind, conversationId, message }, 'fail');
      return { ok: false, code: 'SEND_FAILED', message };
    }
  }

  /** 发送后回查该会话最新一条我方消息，拿到 messageUId。 */
  async resolveSentMessage({ conversationType, targetId, text }) {
    const page = await this.bridge.history({
      conversationType: Number(conversationType),
      targetId: String(targetId),
      timestamp: 0,
      count: 5,
      before: true
    });
    const head = String(text || '').slice(0, 24);
    for (const raw of page.list || []) {
      if (Number(raw.messageDirection) !== 1) continue;
      const content = raw.content && (raw.content.content || raw.content.text);
      if (content && String(content).includes(head)) {
        return { uid: String(raw.messageUId || ''), messageId: Number(raw.messageId || 0) };
      }
    }
    const latest = (page.list || []).find((raw) => Number(raw.messageDirection) === 1);
    return latest ? { uid: String(latest.messageUId || ''), messageId: Number(latest.messageId || 0) } : null;
  }

  /** 自动发送频次状态。 */
  autoState(conversationId) {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const today = this.store.get(
      `SELECT COUNT(*) AS n FROM audit WHERE action = 'send.ok' AND result = 'ok'
       AND json_extract(payload, '$.kind') = 'auto' AND json_extract(payload, '$.conversationId') = ?
       AND created_at >= ?`,
      conversationId,
      dayStart.getTime()
    );
    const last = this.store.get(
      `SELECT created_at FROM audit WHERE action = 'send.ok' AND result = 'ok'
       AND json_extract(payload, '$.kind') = 'auto' AND json_extract(payload, '$.conversationId') = ?
       ORDER BY created_at DESC LIMIT 1`,
      conversationId
    );
    const mine = this.store.get("SELECT value FROM settings WHERE key = 'myUserId'");
    return {
      autoSentToday: Number((today && today.n) || 0),
      lastAutoSentAt: last ? Number(last.created_at) : 0,
      myUserId: mine ? mine.value : ''
    };
  }

  markAutoSent(conversationId) {
    this.store.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      `autoSentAt:${conversationId}`,
      String(Date.now())
    );
  }

  audit(action, target, payload, result) {
    this.store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      randomUUID(),
      action,
      target,
      JSON.stringify(payload || {}),
      result,
      'system',
      Date.now()
    );
  }

  /** 审计查询。 */
  listAudit({ from, to, action, limit = 200 } = {}) {
    const params = [];
    const where = [];
    if (from) {
      where.push('created_at >= ?');
      params.push(Number(from));
    }
    if (to) {
      where.push('created_at <= ?');
      params.push(Number(to));
    }
    if (action) {
      where.push('action LIKE ?');
      params.push(`%${action}%`);
    }
    params.push(Math.min(Number(limit) || 200, 1000));
    const rows = this.store.all(
      `SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`,
      ...params
    );
    return rows.map((row) => ({
      id: row.id,
      action: row.action,
      target: row.target,
      payload: safeJson(row.payload),
      result: row.result,
      operator: row.operator,
      createdAt: row.created_at
    }));
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
