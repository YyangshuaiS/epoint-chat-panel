/**
 * 消息整理（需求文档 6.2 / 9.1 listConversations、listMessages）。
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildXlsx } from '../util/xlsx.js';
import { matchProject } from '../config.js';

export class DigestEngine {
  constructor({ store, config, llm, logger }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
  }

  /** 区间内按会话聚合的卡片。 */
  listConversations(filter = {}) {
    const from = Number(filter.from) || 0;
    const to = Number(filter.to) || Date.now();
    const myUserId = this.myUserId();
    const params = [from, to];
    let extra = '';
    if (filter.type && filter.type !== 'all') {
      extra += ' AND c.conversation_type = ?';
      params.push(Number(filter.type));
    }
    if (filter.keyword) {
      extra += ' AND (m.content_text LIKE ? OR c.title LIKE ?)';
      params.push(`%${filter.keyword}%`, `%${filter.keyword}%`);
    }
    if (filter.onlyMine && myUserId) {
      extra += ' AND m.direction = 1';
    }
    if (filter.unreadOnly) {
      extra += ' AND c.unread > 0';
    }
    params.push(Math.min(Number(filter.limit) || 300, 800));

    const rows = this.store.all(
      `SELECT c.id AS convId, c.title AS title, c.conversation_type AS conversationType,
              c.target_id AS targetId, c.unread AS unread,
              COUNT(m.message_uid) AS messageCount,
              MIN(m.sent_time) AS firstTime, MAX(m.sent_time) AS lastTime
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.sent_time >= ? AND m.sent_time <= ? ${extra}
       GROUP BY c.id
       HAVING messageCount > 0
       ORDER BY lastTime DESC
       LIMIT ?`,
      ...params
    );

    const cards = rows.map((row) => {
      const participants = this.store.all(
        `SELECT sender_name AS name, COUNT(*) AS n FROM messages
         WHERE conversation_id = ? AND sent_time >= ? AND sent_time <= ? AND sender_name <> ''
         GROUP BY sender_name ORDER BY n DESC LIMIT 3`,
        row.convId,
        from,
        to
      );
      const keywords = this.highlight(row.convId, from, to);
      const project = matchProject(this.config.projects, `${row.title} ${keywords.join(' ')}`);
      return {
        conversationId: row.convId,
        title: row.title,
        conversationType: row.conversationType,
        targetId: row.targetId,
        unread: row.unread,
        messageCount: row.messageCount,
        firstTime: row.firstTime,
        lastTime: row.lastTime,
        participants: participants.map((item) => item.name),
        keywords,
        projectId: project ? project.id : '',
        preview: this.preview(row.convId, from, to)
      };
    });

    const projectFilter = filter.project && filter.project !== 'all' ? String(filter.project) : '';
    return projectFilter ? cards.filter((card) => card.projectId === projectFilter) : cards;
  }

  /** 某会话的消息时间线。 */
  listMessages({ conversationId, from, to, limit = 200, offset = 0 } = {}) {
    if (!conversationId) throw new Error('缺少 conversationId');
    const rows = this.store.all(
      `SELECT message_uid AS uid, message_id AS messageId, sender_id AS senderId, sender_name AS senderName,
              direction, message_type AS type, content_text AS text, sent_time AS sentTime
       FROM messages
       WHERE conversation_id = ? AND sent_time >= ? AND sent_time <= ?
       ORDER BY sent_time ASC LIMIT ? OFFSET ?`,
      conversationId,
      Number(from) || 0,
      Number(to) || Date.now(),
      Math.min(Number(limit) || 200, 1000),
      Number(offset) || 0
    );
    return rows.map((row) => ({
      ...row,
      from: Number(row.direction) === 1 ? '我' : row.senderName || row.senderId,
      readable: readableTime(row.sentTime)
    }));
  }

  /** 会话高频词（粗略统计 2-4 字中文片段）。 */
  highlight(conversationId, from, to) {
    const rows = this.store.all(
      `SELECT content_text AS text FROM messages
       WHERE conversation_id = ? AND sent_time >= ? AND sent_time <= ? AND direction <> 1 LIMIT 120`,
      conversationId,
      from,
      to
    );
    const stop = new Set(['这个', '那个', '什么', '怎么', '可以', '我们', '你们', '他们', '一下', '现在', '然后', '就是', '还是', '不是', '没有', '已经']);
    const counter = new Map();
    for (const row of rows) {
      const text = String(row.text || '');
      const tokens = text.match(/[A-Za-z]{3,}|[\u4e00-\u9fa5]{2,4}/g) || [];
      for (const token of tokens) {
        if (stop.has(token)) continue;
        counter.set(token, (counter.get(token) || 0) + 1);
      }
    }
    return [...counter.entries()]
      .filter(([, count]) => count > 1)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([token]) => token);
  }

  preview(conversationId, from, to) {
    const row = this.store.get(
      `SELECT content_text AS text, sender_name AS senderName, direction FROM messages
       WHERE conversation_id = ? AND sent_time >= ? AND sent_time <= ?
       ORDER BY sent_time DESC LIMIT 1`,
      conversationId,
      from,
      to
    );
    if (!row) return '';
    const who = Number(row.direction) === 1 ? '我' : row.senderName || '';
    return `${who ? `${who}：` : ''}${String(row.text || '').slice(0, 80)}`;
  }

  /**
   * 导出会话内容。
   * excel 直接写文件（返回路径），markdown/json 返回内容给前端下载。
   */
  export(filter, format, outDir) {
    const cards = this.listConversations(filter);
    const sections = [];
    for (const card of cards) {
      const messages = this.listMessages({ conversationId: card.conversationId, from: filter.from, to: filter.to, limit: 1000 });
      sections.push({ card, messages });
    }
    if (format === 'json') {
      return { kind: 'json', data: sections };
    }
    if (format === 'excel' || format === 'xlsx') {
      const rows = [['会话', '发言者', '时间', '消息类型', '正文']];
      for (const section of sections) {
        for (const message of section.messages) {
          rows.push([section.card.title, message.from, message.readable, message.type, message.text]);
        }
      }
      const buffer = buildXlsx([{ name: '聊天记录', rows }]);
      const path = join(outDir, `聊天整理_${fmtDate(filter.from)}_${fmtDate(filter.to)}.xlsx`);
      writeFileSync(path, buffer);
      return { kind: 'file', path };
    }
    const lines = [`# 聊天记录整理（${fmtDate(filter.from)} ~ ${fmtDate(filter.to)}）`, ''];
    for (const section of sections) {
      lines.push(`## ${section.card.title}（${section.card.messageCount} 条）`);
      for (const message of section.messages) {
        lines.push(`- ${message.readable} ${message.from}：${message.text}`);
      }
      lines.push('');
    }
    return { kind: 'markdown', data: lines.join('\n') };
  }

  /**
   * 给若干个会话生成一句话摘要（需求 6.2 的「AI 摘要」）。
   * 一次调用处理一批，避免每个会话单独请求。
   */
  async summarize(cards, { maxConversations = 20 } = {}) {
    if (!this.llm || !this.llm.available()) throw new Error('当前没有可用的模型');
    const picked = (cards || []).slice(0, maxConversations).filter((card) => card && card.conversationId);
    if (!picked.length) return [];
    const payload = picked.map((card) => ({
      id: card.conversationId,
      title: card.title,
      count: card.messageCount,
      messages: this.listMessages({
        conversationId: card.conversationId,
        from: 0,
        to: Date.now(),
        limit: 12
      })
        .slice(-12)
        .map((message) => `${message.from}: ${String(message.text || '').slice(0, 120)}`)
    }));
    const prompt = `下面是若干即时通讯会话的最近消息，请为每个会话写一句不超过 40 字的摘要，说明在聊什么、有没有需要我处理的事。
只输出 JSON 数组，每项 {"id": 会话id, "summary": 摘要}。不要编造消息里没有的内容。

${JSON.stringify(payload, null, 2)}`;
    const parsed = await this.llm.completeJson({
      system: '你是开发者的工作助理，擅长把聊天压缩成一句事实摘要。',
      prompt,
      maxTokens: 3000
    });
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
    return list
      .filter((item) => item && item.id && item.summary)
      .map((item) => ({ conversationId: String(item.id), summary: String(item.summary).slice(0, 120) }));
  }

  myUserId() {
    const row = this.store.get("SELECT value FROM settings WHERE key = 'myUserId'");
    return row ? row.value : '';
  }
}

export function readableTime(timestamp) {
  const value = Number(timestamp);
  if (!value) return '';
  const date = new Date(value);
  const pad = (num) => String(num).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtDate(timestamp) {
  return readableTime(timestamp).slice(0, 10);
}
