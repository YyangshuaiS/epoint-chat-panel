/**
 * 任务清单生成（需求文档 6.3）。
 *
 * 与待办的区别：任务清单是「我做过什么」，取材自我发出的消息和我参与处理的问题，
 * 按自然日分组，每天 4-6 条，导出列名对齐工时系统。
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildXlsx } from '../util/xlsx.js';

const REPORT_SYSTEM = `你是开发者的工时填报助手。给你某一天我与同事的即时通讯片段，请把它归纳成当天的任务清单。
要求：
- 每条任务标题不超过 20 字，动宾结构（例如"排查淮安开标异常"），不要用"处理问题"这类空泛表述
- 每条任务内容 60-120 字，包含：项目/模块、遇到的问题现象、我的处理动作、结论或进展
- 只使用我实际发出或参与的内容，不推测、不编造项目编号、人名、报错
- 按重要程度排序，第一条是当天主线
- 如果当天消息很少，可以少于目标条数，不要凑数
输出 JSON 数组，每项字段：title、content。
不要输出 JSON 以外的任何内容。`;

export class ReportEngine {
  constructor({ store, config, llm, logger }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
  }

  /** 生成任务清单（同区间覆盖为新版本，保留历史）。 */
  async generate({ from, to, perDay, includeWeekend = false } = {}) {
    const fromDate = normalizeDate(from);
    const toDate = normalizeDate(to);
    if (!fromDate || !toDate) throw new Error('时间区间不合法');
    if (fromDate > toDate) throw new Error('开始日期不能晚于结束日期');

    const targetPerDay = clamp(Number(perDay) || Number(this.config.perDayTasks) || 5, 1, 12);
    const reportId = randomUUID();
    const days = enumerateDays(fromDate, toDate).filter((day) =>
      includeWeekend ? true : !isWeekend(day)
    );

    const allItems = [];
    for (const day of days) {
      const items = await this.generateDay(day, targetPerDay);
      items.forEach((item, index) => {
        allItems.push({ day, seq: index + 1, title: item.title, content: item.content, sources: item.sources || [] });
      });
    }

    const version = this.nextVersion(fromDate, toDate);
    this.store.transaction(() => {
      this.store.run(
        'INSERT INTO task_reports (id, from_date, to_date, params_json, status, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        reportId,
        fromDate,
        toDate,
        JSON.stringify({ perDay: targetPerDay, includeWeekend }),
        'draft',
        version,
        Date.now()
      );
      for (const item of allItems) {
        this.store.run(
          'INSERT INTO task_items (id, report_id, day, seq, title, content, source_msg_uids, edited) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
          randomUUID(),
          reportId,
          item.day,
          item.seq,
          item.title,
          item.content,
          JSON.stringify({ v: 1, uids: item.sources || [] })
        );
      }
    });
    return this.get(reportId);
  }

  /** 重新生成某一天（保留其它天）。 */
  async regenerateDay(reportId, day) {
    const report = this.get(reportId);
    if (!report) throw new Error('任务清单不存在');
    const params = report.params || {};
    const perDay = clamp(Number(params.perDay) || 5, 1, 12);
    const items = await this.generateDay(day, perDay);
    this.store.transaction(() => {
      this.store.run('DELETE FROM task_items WHERE report_id = ? AND day = ?', reportId, day);
      items.forEach((item, index) => {
        this.store.run(
          'INSERT INTO task_items (id, report_id, day, seq, title, content, source_msg_uids, edited) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
          randomUUID(),
          reportId,
          day,
          index + 1,
          item.title,
          item.content,
          JSON.stringify({ v: 1, uids: item.sources || [] })
        );
      });
    });
    return this.get(reportId);
  }

  /** 生成一天的内容。 */
  async generateDay(day, perDay) {
    const start = dayStart(day);
    const end = dayStart(day, true);
    const myUserId = this.myUserId();
    const rows = this.store.all(
      `SELECT m.message_uid AS uid, m.conversation_id AS convId, m.content_text AS text, m.sent_time AS sentTime,
              m.direction AS direction, m.sender_name AS senderName, c.title AS convTitle,
              c.conversation_type AS convType
       FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
       WHERE m.sent_time >= ? AND m.sent_time < ? AND m.direction = 1
       ORDER BY m.sent_time ASC LIMIT 400`,
      start,
      end
    );
    // 我回复过的话题：当天我发出过消息的会话里，对方的问题
    const conversationIds = [...new Set(rows.map((row) => row.convId))];
    const contextMessages = [];
    for (const convId of conversationIds.slice(0, 40)) {
      const list = this.store.all(
        `SELECT message_uid AS uid, conversation_id AS convId, content_text AS text,
                sent_time AS sentTime, direction, sender_name AS senderName
         FROM messages WHERE conversation_id = ? AND sent_time >= ? AND sent_time < ?
         ORDER BY sent_time ASC LIMIT 60`,
        convId,
        start,
        end
      );
      contextMessages.push(...list);
    }

    if (!rows.length) return [];

    const conversationMeta = new Map();
    for (const row of rows) {
      if (!conversationMeta.has(row.convId)) {
        conversationMeta.set(row.convId, {
          title: row.convTitle || '',
          type: Number(row.convType || 1)
        });
      }
    }
    // 来源归因使用当天全部上下文消息，但不把这些字段送进生成提示词。
    const sourceByUid = new Map();
    for (const row of contextMessages) {
      const meta = conversationMeta.get(row.convId) || {};
      sourceByUid.set(row.uid, { ...row, convTitle: meta.title, convType: meta.type });
    }
    for (const row of rows) sourceByUid.set(row.uid, row);
    const sourceRows = [...sourceByUid.values()];

    const payload = {
      date: day,
      conversationCount: conversationIds.length,
      myMessages: rows.map((row) => ({
        conv: row.convTitle || '',
        text: String(row.text || '').slice(0, 240)
      })),
      context: contextMessages.slice(0, 200).map((message) => ({
        from: Number(message.direction) === 1 ? '我' : message.senderName || '',
        text: String(message.text || '').slice(0, 160)
      }))
    };

    let items;
    try {
      const prompt = `请把下面这一天我参与的工作归纳成 ${perDay} 条左右的任务（可少不可凑数）。\n\n${JSON.stringify(payload, null, 2)}`;
      const parsed = await this.llm.completeJson({ system: REPORT_SYSTEM, prompt, maxTokens: 5000 });
      items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
    } catch (error) {
      this.logger.warn(`生成 ${day} 任务失败：${error instanceof Error ? error.message : String(error)}`);
      items = fallbackItems(rows, perDay);
    }

    const cleaned = items
      .map((item) => ({
        title: String(item.title || '').slice(0, 40),
        content: String(item.content || '').slice(0, 400)
      }))
      .filter((item) => item.title && item.content);

    const finalItems = cleaned.length ? mergeToRange(cleaned, perDay) : fallbackItems(rows, perDay);
    const validUids = new Set(sourceRows.map((row) => String(row.uid || '')).filter(Boolean));
    const singleConversationSources = conversationIds.length === 1
      ? normalizeSourceUids(sourceRows.map((row) => row.uid), validUids)
      : [];
    // 任务生成完全沿用原逻辑；来源在生成后独立归因，不影响标题、内容和条数。
    return finalItems.map((item) => {
      const explicit = normalizeSourceUids(item.sources, validUids);
      const sources = explicit.length
        ? explicit
        : singleConversationSources.length
          ? singleConversationSources
          : inferSourceUids(item, sourceRows, validUids);
      return { ...item, sources: normalizeSourceUids(sources, validUids) };
    });
  }

  nextVersion(fromDate, toDate) {
    const row = this.store.get(
      'SELECT MAX(version) AS v FROM task_reports WHERE from_date = ? AND to_date = ?',
      fromDate,
      toDate
    );
    return Number((row && row.v) || 0) + 1;
  }

  /** 最新一份清单（可指定区间）。 */
  latest({ from, to } = {}) {
    const row = from && to
      ? this.store.get('SELECT * FROM task_reports WHERE from_date = ? AND to_date = ? ORDER BY version DESC LIMIT 1', from, to)
      : this.store.get('SELECT * FROM task_reports ORDER BY created_at DESC LIMIT 1');
    return row ? this.get(row.id) : null;
  }

  get(reportId) {
    const report = this.store.get('SELECT * FROM task_reports WHERE id = ?', reportId);
    if (!report) return null;
    const rows = this.store.all('SELECT * FROM task_items WHERE report_id = ? ORDER BY day ASC, seq ASC', reportId);
    const items = this.decorateSources(rows);
    return {
      id: report.id,
      fromDate: report.from_date,
      toDate: report.to_date,
      params: safeJson(report.params_json) || {},
      status: report.status,
      version: report.version,
      createdAt: report.created_at,
      items,
      days: groupByDay(items)
    };
  }

  /** 从持久化的真实消息 UID 反查联系人/群名；旧报告也能复用同一展示逻辑。 */
  decorateSources(rows) {
    return rows.map((row) => {
      const stored = safeJson(row.source_msg_uids);
      // 旧版数组把当天全部消息挂给每条任务，不能当作真实来源；v1 对象才是逐任务绑定。
      const trusted = Boolean(stored && !Array.isArray(stored) && Number(stored.v) >= 1);
      const sourceMessageUids = trusted ? normalizeSourceUids(stored.uids || []) : [];
      let sources = [];
      if (sourceMessageUids.length) {
        const placeholders = sourceMessageUids.map(() => '?').join(',');
        const found = this.store.all(
          `SELECT m.conversation_id AS conversationId, c.conversation_type AS conversationType,
                  c.title AS title, MIN(m.sent_time) AS firstSentTime
           FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
           WHERE m.message_uid IN (${placeholders})
           GROUP BY m.conversation_id, c.conversation_type, c.title
           ORDER BY firstSentTime ASC`,
          ...sourceMessageUids
        );
        sources = found.filter((item) => item.conversationId).map((item) => {
          const conversationType = Number(item.conversationType || 1) === 3 ? 3 : 1;
          const title = String(item.title || '未知会话');
          return {
            conversationId: item.conversationId,
            conversationType,
            title,
            label: (conversationType === 3 ? '群组 · ' : '私聊 · ') + title
          };
        });
      }
      return {
        id: row.id,
        day: row.day,
        seq: row.seq,
        title: row.title,
        content: row.content,
        edited: Boolean(row.edited),
        overtime: isWeekend(row.day),
        sources,
        sourceLabel: sources.length
          ? sources.map((item) => item.label).join('、')
          : trusted ? '来源待核对' : '来源待核对（旧版清单）'
      };
    });
  }

  updateItem(itemId, patch) {
    const row = this.store.get('SELECT * FROM task_items WHERE id = ?', itemId);
    if (!row) throw new Error('任务条目不存在');
    const title = patch.title !== undefined ? String(patch.title) : row.title;
    const content = patch.content !== undefined ? String(patch.content) : row.content;
    const seq = patch.seq !== undefined ? Number(patch.seq) : row.seq;
    this.store.run(
      'UPDATE task_items SET title = ?, content = ?, seq = ?, edited = 1 WHERE id = ?',
      title,
      content,
      seq,
      itemId
    );
    return this.get(row.report_id);
  }

  /** 导出：markdown / excel / json / csv。 */
  export(reportId, format, outDir) {
    const report = this.get(reportId);
    if (!report) throw new Error('任务清单不存在');
    const stamp = `${report.fromDate}_${report.toDate}`;
    const base = join(outDir, `工时填报_${stamp}`);
    const items = report.items || [];
    if (format === 'json') {
      const path = `${base}.json`;
      writeFileSync(path, JSON.stringify(report, null, 2), 'utf8');
      return { path };
    }
    if (format === 'excel' || format === 'xlsx') {
      const rows = [['序号', '任务名称', '来源', '工作内容', '日期']];
      let index = 0;
      for (const day of Object.keys(report.days || {}).sort()) {
        for (const item of report.days[day]) {
          index += 1;
          rows.push([index, item.title, item.sourceLabel || '来源待核对', item.content, item.day]);
        }
      }
      const buffer = buildXlsx([{ name: '工时填报', rows }]);
      const path = `${base}.xlsx`;
      writeFileSync(path, buffer);
      return { path };
    }
    if (format === 'csv') {
      const lines = ['序号,任务名称,来源,工作内容,日期'];
      let index = 0;
      for (const item of items) {
        index += 1;
        lines.push([index, item.title, item.sourceLabel || '来源待核对', item.content, item.day].map(csvCell).join(','));
      }
      const path = `${base}.csv`;
      writeFileSync(path, `\uFEFF${lines.join('\r\n')}`, 'utf8');
      return { path };
    }
    // 默认 markdown
    const lines = [`# 工时任务清单（${report.fromDate} ~ ${report.toDate}）`, ''];
    for (const day of Object.keys(report.days || {}).sort()) {
      lines.push(`## ${day}`);
      for (const item of report.days[day]) {
        lines.push(`${item.seq}. **${item.title}** — ${item.content}\n   来源：${item.sourceLabel || '来源待核对'}`);
      }
      lines.push('');
    }
    const path = `${base}.md`;
    writeFileSync(path, lines.join('\n'), 'utf8');
    return { path };
  }

  myUserId() {
    const row = this.store.get("SELECT value FROM settings WHERE key = 'myUserId'");
    return row ? row.value : '';
  }
}

/** 只接受字符串 UID；可选 validSet 用来拒绝当天不存在的消息 ID。 */
function normalizeSourceUids(values, validSet) {
  const result = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const uid = String(value || '');
    if (!uid || seen.has(uid) || (validSet && !validSet.has(uid))) continue;
    seen.add(uid);
    result.push(uid);
    if (result.length >= 100) break;
  }
  return result;
}

/** 常见连接词不参与来源匹配，避免任务和无关会话因“处理/问题”等词误关联。 */
const SOURCE_STOP_BIGRAMS = new Set([
  '一个', '这个', '那个', '我们', '你们', '他们', '可以', '需要', '已经', '还是', '没有', '不是',
  '就是', '进行', '以及', '因为', '所以', '如果', '但是', '然后', '问题', '处理', '相关', '目前',
  '现在', '可能', '应该', '不能', '不会', '通过', '使用', '查看', '确认', '一下', '什么', '怎么',
  '时候', '这边', '那边', '还有', '并且', '同时', '继续', '跟进', '沟通', '反馈'
]);

function sourceTokens(text) {
  const value = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const word of value.match(/[a-z0-9][a-z0-9_./-]{1,}/g) || []) tokens.add(word);
  for (const run of value.match(/[\u4e00-\u9fff]+/g) || []) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bigram = chars[i] + chars[i + 1];
      if (!SOURCE_STOP_BIGRAMS.has(bigram)) tokens.add(bigram);
    }
  }
  return tokens;
}

/**
 * 生成完成后按文本证据给任务挂来源；模型返回的任何来源字段都不参与。
 * 标题词权重更高；多个会话都达到相关阈值时并列展示。
 */
function inferSourceUids(item, rows, validSet) {
  const fullText = `${String(item.title || '')} ${String(item.content || '')}`;
  const titleTokens = sourceTokens(item.title);
  const allTokens = sourceTokens(fullText);
  if (!allTokens.size) return [];
  const scored = [];
  for (const row of rows) {
    const uid = String(row.uid || '');
    if (!uid || (validSet && !validSet.has(uid))) continue;
    const rowTokens = sourceTokens(row.text);
    if (!rowTokens.size) continue;
    let overlap = 0;
    for (const token of rowTokens) {
      if (!allTokens.has(token)) continue;
      overlap += /[a-z0-9]/.test(token) ? 2 : 1;
    }
    // 单个通用中文词不足以证明来源；英文/编号词本身更有辨识度。
    if (overlap < 2) continue;
    let score = overlap / Math.sqrt(allTokens.size * rowTokens.size);
    let titleOverlap = 0;
    for (const token of rowTokens) if (titleTokens.has(token)) titleOverlap += 1;
    if (titleOverlap) score += Math.min(0.12, titleOverlap * 0.04);
    if (row.convTitle && fullText.includes(String(row.convTitle))) score += 0.3;
    if (score >= 0.06) scored.push({ uid, score });
  }
  if (!scored.length) return [];
  const best = scored.reduce((max, row) => Math.max(max, row.score), 0);
  const cutoff = Math.max(0.06, best * 0.52);
  return normalizeSourceUids(
    scored.filter((row) => row.score >= cutoff).sort((a, b) => b.score - a.score).map((row) => row.uid),
    validSet
  );
}

function mergeSourceUids(items) {
  return normalizeSourceUids(items.flatMap((item) => Array.isArray(item.sources) ? item.sources : []));
}

function csvCell(value) {
  const text = String(value === null || value === undefined ? '' : value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function groupByDay(items) {
  const result = {};
  for (const item of items) {
    if (!result[item.day]) result[item.day] = [];
    result[item.day].push(item);
  }
  return result;
}

/** 消息太少时的兜底归纳（不依赖模型）。 */
function fallbackItems(rows, perDay) {
  const byConversation = new Map();
  for (const row of rows) {
    const key = row.convTitle || row.convId;
    if (!byConversation.has(key)) byConversation.set(key, []);
    byConversation.get(key).push(row);
  }
  const items = [];
  for (const [conv, list] of byConversation) {
    const sample = list.map((row) => String(row.text || '').slice(0, 60)).filter(Boolean).slice(0, 3).join('；');
    items.push({
      title: `${conv.slice(0, 12)} 沟通处理`.slice(0, 20),
      content: `在「${conv}」中处理 ${list.length} 条沟通：${sample}`.slice(0, 200),
      sources: list.map((row) => row.uid).filter(Boolean).slice(0, 100)
    });
    if (items.length >= perDay) break;
  }
  return items;
}

/** 不足/超过目标条数时的合并与截断。 */
function mergeToRange(items, perDay) {
  const max = perDay + 1;
  const min = Math.max(1, perDay - 1);
  if (items.length > max) {
    const head = items.slice(0, max - 1);
    const rest = items.slice(max - 1);
    head.push({
      title: items[0].title,
      content: rest.map((item) => item.title).join('；').slice(0, 200),
      sources: mergeSourceUids(rest)
    });
    return head;
  }
  if (items.length > min) return items;
  if (items.length <= 1) return items;
  // 条数不足：保留前 min-1 条，把剩下的合并进最后一条，避免总条数不增反降
  const keepCount = Math.max(1, min - 1);
  const keep = items.slice(0, keepCount);
  const rest = items.slice(keepCount);
  if (rest.length) {
    keep.push({
      title: rest[0].title,
      content: rest.map((item) => item.content).join(' ').slice(0, 300),
      sources: mergeSourceUids(rest)
    });
  }
  return keep;
}

function normalizeDate(value) {
  if (!value) return '';
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function enumerateDays(from, to) {
  const days = [];
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  for (let cursor = start; cursor <= end; cursor = new Date(cursor.getTime() + 86400000)) {
    days.push(formatDay(cursor));
    if (days.length > 90) break;
  }
  return days;
}

function dayStart(day, endOfDay = false) {
  const date = new Date(`${day}T00:00:00`);
  return endOfDay ? date.getTime() + 86400000 : date.getTime();
}

function formatDay(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isWeekend(day) {
  const date = new Date(`${day}T00:00:00`);
  const dow = date.getDay();
  return dow === 0 || dow === 6;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
