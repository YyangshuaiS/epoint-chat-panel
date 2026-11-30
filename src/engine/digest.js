/**
 * 消息整理（需求文档 6.2 / 9.1 listConversations、listMessages）。
 */
import { matchProject } from '../config.js';

export class DigestEngine {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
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

  /** 导出会话内容。 */
  export(filter, format) {
    const cards = this.listConversations(filter);
    const sections = [];
    for (const card of cards) {
      const messages = this.listMessages({ conversationId: card.conversationId, from: filter.from, to: filter.to, limit: 1000 });
      sections.push({ card, messages });
    }
    if (format === 'json') {
      return { kind: 'json', data: sections };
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
