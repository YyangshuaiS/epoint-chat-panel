/**
 * 任务清单生成（需求文档 6.3）。
 *
 * 与待办的区别：任务清单是「工作产出」，取材自我发出的消息和我参与处理的问题，
 * 按自然日分组，每天 4-6 条，导出列名对齐工时系统。
 *
 * 正文按工作日报口径书写：以事项为主语客观陈述，不出现「谁反馈了什么、我做了什么」
 * 这类对话式复盘；提示词见 REPORT_SYSTEM，命中 DIALOGIC 只记日志不改写输出。
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildXlsx } from '../util/xlsx.js';

const REPORT_SYSTEM = `你是开发者的工时填报助手。给你某一天的即时通讯片段，请把它归纳成当天的任务清单（工作日报口径）。

写作口径（必须严格遵守）：
- 每条任务是一个「工作事项」，用书面语客观陈述：做了什么、怎么做的、结果如何
- 句子的主语是事项本身，通常直接省略主语写动作与结论，例如「核对页面展示号码来源，确认 400 电话为历史截图，当前配置无误」
- 禁止对话式叙述：不要写「某某反馈/要求/表示/说」「我回复/我告知/我让对方」「对方称」「她判断」「让其再试」「跟我说」这类句子
- 不出现人称：不要出现「我」「你」「他」「她」「对方」「大家」以及任何同事姓名、昵称
- 不写沟通动作本身（沟通、反馈、回复、告知、转达、催促、请示），只写这件事本身的技术处理与结论
- 每条内容 60-120 字，包含：项目/模块、问题现象、处理动作、结论或进展
- 标题不超过 20 字，动宾结构，例如「排查正式环境工单权限异常」；不要用「处理问题」「沟通协调」这类空泛表述
- 按重要程度排序，第一条是当天主线
- 只有一份材料时也可以只写 1 条；材料少就少写，不要凑数，不要把几条无关的事硬拼成一条
- 只使用材料里出现的事实，不推测、不编造项目编号、报错信息、结论

示例：
不合格：郑心雨反馈两个标段交易文件价格应为 0 但页面修改未生效，我核对后直接改数据并回复已改。
合格：两个标段交易文件价格应为 0，页面修改后未生效；核对标段数据后修正价格字段，并清理合同备案名称中的分号，相关标段数据恢复正常。

输出 JSON 数组，每项字段：title、content。
不要输出 JSON 以外的任何内容。`;

/** 对话式叙述的特征词：命中说明模型没按日报口径输出，仅用于日志告警。 */
const DIALOGIC = /(?:^|[，。；：、\s])我(?![方们])|对方(?:称|说|反馈|回复|表示|要求)|(?:反馈|回复|告知|催促|转达)说|让其|让她|让他|跟我说/;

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
      // 私聊不给对方姓名、上下文只标「我/他人」：日报口径的正文里不允许出现人称
      myMessages: rows.map((row) => ({
        conv: Number(row.convType || 1) === 3 ? (row.convTitle || '群组') : '私聊',
        text: String(row.text || '').slice(0, 240)
      })),
      context: contextMessages.slice(0, 200).map((message) => ({
        who: Number(message.direction) === 1 ? '我' : '他人',
        text: String(message.text || '').slice(0, 160)
      }))
    };

    let items;
    try {
      const prompt = `下面是 ${day} 的即时通讯原始片段，who/conv 只用于判断上下文，不要写进输出。请按工作日报口径归纳成 ${perDay} 条左右的任务（可少不可凑数）。\n\n${JSON.stringify(payload, null, 2)}`;
      const parsed = await this.llm.completeJson({
        system: REPORT_SYSTEM,
        prompt,
        maxTokens: 16000,
        reasoningEffort: 'none'
      });
      items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`生成 ${day} 任务失败：${message}`);
      // 不能再用“按人汇总”兜底冒充任务清单；失败就明确返回，让用户重试。
      throw new Error(`生成 ${day} 任务失败：${message}。本次未写入任务清单，请稍后重试。`);
    }

    const cleaned = items
      .map((item) => ({
        title: String(item.title || '').slice(0, 40),
        content: String(item.content || '').slice(0, 400)
      }))
      .filter((item) => item.title && item.content);

    const dialogic = cleaned.filter((item) => DIALOGIC.test(String(item.title || '') + String(item.content || '')));
    if (dialogic.length) {
      this.logger.warn(`生成 ${day} 的任务有 ${dialogic.length} 条含对话式叙述：${dialogic[0].title}`);
    }

    if (!cleaned.length) {
      throw new Error(`生成 ${day} 任务失败：模型没有返回有效任务。本次未写入任务清单，请稍后重试。`);
    }
    const finalItems = mergeToRange(cleaned, perDay);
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

  // ---------------------------------------------------------------- 排查结论

  /**
   * 某天已出结论的排查（2026-12-03 设计文档 P2「结论导出」）。
   *
   * 只读 cases.conclusion_json，不改任务清单生成逻辑——日报仍按"我发出的消息"
   * 归纳，排查结论作为独立材料供导出与核对使用。
   */
  conclusionsOf(fromDate, toDate) {
    const from = dayStart(fromDate);
    const to = dayStart(toDate, true);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
    const rows = this.store.all(
      `SELECT c.id AS caseId, c.todo_id AS todoId, c.conclusion_json AS conclusionJson, c.round AS round,
              t.title AS todoTitle, t.conversation_id AS conversationId, t.project_id AS projectId,
              conv.title AS conversationTitle, conv.conversation_type AS conversationType
       FROM cases c
       JOIN todos t ON t.id = c.todo_id
       LEFT JOIN conversations conv ON conv.id = t.conversation_id
       WHERE c.invest_status = 'concluded' AND c.conclusion_json <> ''
       ORDER BY c.rowid DESC LIMIT 500`
    );
    return rows.map((row) => {
      const conclusion = safeJson(row.conclusionJson) || {};
      const concludedAt = Number(conclusion.concludedAt || 0);
      return {
        caseId: row.caseId,
        todoId: row.todoId,
        todoTitle: row.todoTitle || '',
        conversationTitle: row.conversationTitle || '',
        conversationType: Number(row.conversationType || 1),
        projectId: row.projectId || '',
        round: Number(row.round || 0),
        concludedAt,
        problem: String(conclusion.problem || ''),
        cause: String(conclusion.cause || ''),
        solution: String(conclusion.solution || ''),
        evidence: Array.isArray(conclusion.evidence) ? conclusion.evidence.slice(0, 10) : [],
        confidence: Number(conclusion.confidence || 0),
        source: String(conclusion.source || 'investigation')
      };
    }).filter((item) => item.concludedAt >= from && item.concludedAt < to);
  }

  /** 导出排查结论明细（json / excel / csv / markdown），文件名带区间。 */
  exportConclusions({ from, to, format = 'markdown' } = {}, outDir) {
    const fromDate = normalizeDate(from);
    const toDate = normalizeDate(to);
    if (!fromDate || !toDate) throw new Error('时间区间不合法');
    const conclusions = this.conclusionsOf(fromDate, toDate);
    if (!conclusions.length) throw new Error('该区间没有已得出结论的排查');
    const stamp = `${fromDate}_${toDate}`;
    const base = join(outDir || '.', `排查结论_${stamp}`);
    const rowsData = conclusions.map((item, index) => ({
      seq: index + 1,
      day: formatDay(new Date(item.concludedAt)),
      标题: item.todoTitle,
      问题定位: item.problem,
      原因: item.cause,
      解决方案: item.solution,
      证据: item.evidence.join('；'),
      轮次: item.round,
      置信度: item.confidence ? Math.round(item.confidence * 100) + '%' : '',
      会话: (item.conversationType === 3 ? '群组 · ' : '私聊 · ') + (item.conversationTitle || '')
    }));

    if (format === 'json') {
      const path = `${base}.json`;
      writeFileSync(path, JSON.stringify({ from: fromDate, to: toDate, conclusions }, null, 2), 'utf8');
      return { path, count: conclusions.length };
    }
    if (format === 'excel' || format === 'xlsx') {
      const header = ['序号', '日期', '标题', '问题定位', '原因', '解决方案', '证据', '轮次', '置信度', '会话'];
      const rows = [header, ...rowsData.map((item) => [
        item.seq, item.day, item.标题, item.问题定位, item.原因, item.解决方案, item.证据, item.轮次, item.置信度, item.会话
      ])];
      const buffer = buildXlsx([{ name: '排查结论', rows }]);
      const path = `${base}.xlsx`;
      writeFileSync(path, buffer);
      return { path, count: conclusions.length };
    }
    if (format === 'csv') {
      const header = ['序号', '日期', '标题', '问题定位', '原因', '解决方案', '证据', '轮次', '置信度', '会话'];
      const lines = [header.join(',')];
      for (const item of rowsData) {
        lines.push([item.seq, item.day, item.标题, item.问题定位, item.原因, item.解决方案, item.证据, item.轮次, item.置信度, item.会话]
          .map(csvCell).join(','));
      }
      const path = `${base}.csv`;
      writeFileSync(path, `\uFEFF${lines.join('\r\n')}`, 'utf8');
      return { path, count: conclusions.length };
    }
    const lines = [`# 排查结论明细（${fromDate} ~ ${toDate}）`, ''];
    for (const item of conclusions) {
      lines.push(`## ${formatDay(new Date(item.concludedAt))} · ${item.todoTitle}`);
      if (item.problem) lines.push(`- **问题定位**：${item.problem}`);
      if (item.cause) lines.push(`- **原因**：${item.cause}`);
      if (item.solution) lines.push(`- **解决方案**：${item.solution}`);
      if (item.evidence.length) lines.push(`- **证据**：${item.evidence.join('；')}`);
      lines.push(`- **来源**：${(item.conversationType === 3 ? '群组 · ' : '私聊 · ') + (item.conversationTitle || '')}（第 ${item.round} 轮，置信度 ${Math.round(item.confidence * 100)}%）`);
      lines.push('');
    }
    const path = `${base}.md`;
    writeFileSync(path, lines.join('\n'), 'utf8');
    return { path, count: conclusions.length };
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

/**
 * 只做上限截断，不再凑数合并。
 * 历史上「条数不足就拼成一条」会把几条无关事项的标题缝进同一段正文，
 * 日报口径下这是最典型的脏数据；提示词已明确「材料少就少写」，这里保持原样。
 */
function mergeToRange(items, perDay) {
  const max = Math.max(1, perDay + 1);
  return items.length > max ? items.slice(0, max) : items;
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
