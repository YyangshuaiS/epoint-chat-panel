/**
 * 办理工作台（重设计 2026-12-01 第 8 / 9 章）。
 *
 * 核心变化：
 *   - 草稿分两层：replyText 是可直接发送的 IM 正文，internalSummary / evidence / missing
 *     只给经办人看，默认不外发；
 *   - 不再输出「问题判断 / 依据 / 建议处理 / 待确认项」四段式长文；
 *   - 办理是动作不是页面：analyzeTodo 直接在当前事项上生成或复用 Case 与草稿。
 */
import { randomUUID } from 'node:crypto';
import { readClaudeSections, searchCode } from './code-search.js';
import { matchProject, writableModulesOf } from '../config.js';
import { resolveProjectByPeople } from '../engine/project-people.js';

const DRAFT_SYSTEM = `你是新点公共资源交易系统的开发助手，正在准备一条发给同事的即时通讯回复。
你要同时产出两样东西：给对方看的短回复，和给我自己看的内部诊断。

硬规则：
1. replyText 是最终会发到 IM 里的正文，必须像同事之间的正常说话，不能是分析报告。
2. 普通答复 80–160 字，硬上限 200 字；信息不足时的追问 20–60 字，硬上限 80 字。
3. 禁止出现「问题判断 / 依据 / 建议处理 / 待确认项」这类标题，禁止 Markdown 标题和列表符号。
4. 禁止输出文件路径、行号、代码片段、检索过程、模型推理；这些只能放 internalSummary / evidence。
5. 不编造结论：依据不足时先说初步判断，再给出一个最必要的验证动作；不确定就改成追问。
6. 一次最多问 2 个关键缺失信息，不要复述对方已经说过的内容。
7. 不要写"希望以上对你有帮助"这类客套尾巴。

输出 JSON 对象，字段：
- replyText: 字符串，可直接发送的 IM 正文
- internalSummary: 字符串数组，最多 3 条内部结论（给经办人看）
- missing: 字符串数组，最多 3 条仍需确认的信息
- confidence: 0 到 1 的小数
- followup: 布尔，true 表示当前更适合先追问而不是给结论
不要输出 JSON 以外的任何内容。`;

/** 硬上限：普通答复 200 字，追问 80 字（不含 AI 标注）。 */
export const REPLY_LIMIT = { answer: 200, followup: 80, manual: 200 };

export class CaseRunner {
  constructor({ store, config, llm, logger, syncer }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
    this.syncer = syncer;
    /** 会话成员键缓存：办理时按人员定位项目，避免重复扫会话消息。 */
    this.memberCache = new Map();
  }

  /** 由事项创建（或复用）Case，不改工作状态，只标分析状态。 */
  createFromTodo(todoId) {
    const todoRow = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    if (!todoRow) throw new Error('事项不存在');
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', todoRow.conversation_id);
    // 同一事项复用同一个 Case：办理是动作，不重复造壳
    const existing = this.store.get('SELECT * FROM cases WHERE todo_id = ? ORDER BY created_at DESC LIMIT 1', todoId);
    if (existing) {
      // 历史上下文可能由旧版本或后续补齐产生，复用 Case 时必须重新装配消息。
      const oldContext = safeJson(existing.context_json) || {};
      const resolved = this.resolveProjectFor({
        conversation,
        text: `${todoRow.title} ${todoRow.summary} ${conversation ? conversation.title : ''}`,
        todoRow
      });
      const project = resolved.project;
      const context = {
        ...oldContext,
        source: 'todo',
        todoId,
        conversationId: todoRow.conversation_id,
        conversationTitle: conversation ? conversation.title : '',
        projectId: project ? project.id : todoRow.project_id || oldContext.projectId || '',
        projectSource: resolved.source || String(todoRow.project_source || ''),
        projectMember: resolved.memberLabel || String(todoRow.project_member || ''),
        lastMessage: todoRow.summary || '',
        messages: this.todoMessages(todoId)
      };
      this.store.run(
        'UPDATE cases SET title = ?, project_id = ?, context_json = ? WHERE id = ?',
        todoRow.title,
        context.projectId,
        JSON.stringify(context),
        existing.id
      );
      this.setAnalysisStatus(todoId, 'ready');
      return this.get(existing.id);
    }
    const messages = this.todoMessages(todoId);
    const resolved = this.resolveProjectFor({
      conversation,
      text: `${todoRow.title} ${todoRow.summary} ${conversation ? conversation.title : ''}`,
      todoRow
    });
    const project = resolved.project;
    const id = randomUUID();
    const context = {
      source: 'todo',
      todoId,
      conversationId: todoRow.conversation_id,
      conversationTitle: conversation ? conversation.title : '',
      projectId: project ? project.id : todoRow.project_id || '',
      projectSource: resolved.source || String(todoRow.project_source || ''),
      projectMember: resolved.memberLabel || String(todoRow.project_member || ''),
      lastMessage: todoRow.summary || '',
      messages
    };
    this.store.run(
      'INSERT INTO cases (id, todo_id, title, project_id, status, context_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      todoId,
      todoRow.title,
      context.projectId,
      'open',
      JSON.stringify(context),
      Date.now()
    );
    this.setAnalysisStatus(todoId, 'queued');
    return this.get(id);
  }

  /** 由会话直接创建 Case（消息视图里也能办理）。 */
  createFromConversation({ conversationId, messageUid }) {
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', conversationId);
    if (!conversation) throw new Error('会话不存在');
    const messages = this.recentMessages(conversationId, 20, messageUid);
    const last = messages.length ? messages[messages.length - 1] : null;
    const title = String((last && last.text) || conversation.title || '办理').slice(0, 40);
    const resolved = this.resolveProjectFor({ conversation, text: `${title} ${conversation.title}` });
    const project = resolved.project;
    const id = randomUUID();
    this.store.run(
      'INSERT INTO cases (id, todo_id, title, project_id, status, context_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      null,
      title,
      project ? project.id : '',
      'open',
      JSON.stringify({
        source: 'conversation',
        conversationId,
        conversationTitle: conversation.title,
        projectId: project ? project.id : '',
        projectSource: resolved.source || '',
        projectMember: resolved.memberLabel || '',
        messages
      }),
      Date.now()
    );
    return this.get(id);
  }

  get(caseId) {
    const row = this.store.get('SELECT * FROM cases WHERE id = ?', caseId);
    if (!row) return null;
    const drafts = this.store.all('SELECT * FROM drafts WHERE case_id = ? ORDER BY created_at DESC', caseId);
    return {
      id: row.id,
      todoId: row.todo_id,
      title: row.title,
      projectId: row.project_id,
      status: row.status,
      context: safeJson(row.context_json) || {},
      createdAt: row.created_at,
      drafts: drafts.map((draft) => this.draftOf(draft))
    };
  }

  draftOf(row) {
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

  getDraft(draftId) {
    const row = this.store.get('SELECT * FROM drafts WHERE id = ?', draftId);
    return row ? this.draftOf(row) : null;
  }

  /** 事项上的便捷入口：不跳页，直接拿到 Case + 草稿。 */
  analyzeTodo(todoId, { mode = 'answer' } = {}) {
    const item = this.createFromTodo(todoId);
    return this.analyze(item.id, { mode });
  }

  /** 分析并生成结构化草稿。 */
  async analyze(caseId, { mode = 'answer' } = {}) {
    const item = this.get(caseId);
    if (!item) throw new Error('Case 不存在');
    const todo = item.todoId ? this.store.get('SELECT * FROM todos WHERE id = ?', item.todoId) : null;
    if (todo) this.setAnalysisStatus(todo.id, 'running', { version: Number(todo.version || 1) });
    const project = (this.config.projects || []).find((entry) => entry.id === item.projectId) || null;
    const facts = this.extractFacts(item);
    const claudeSections = project && project.claudeMdPath ? readClaudeSections(project.claudeMdPath) : { exists: false, sections: [] };
    const { evidence, missing } = this.collectEvidence(item, project, facts);

    const card = buildSessionCard({ item, project, facts, claudeSections, projectBasis: projectBasisText(item.context) });
    let structured = null;
    let degraded = false;
    let error = '';
    try {
      const raw = await this.llm.completeJson({
        system: DRAFT_SYSTEM,
        prompt: [
          card,
          '',
          '## 项目约定章节索引',
          claudeSections.exists
            ? claudeSections.sections.map((section) => `- ${section.title}：${section.summary}`).join('\n')
            : '（未找到项目 CLAUDE.md）',
          '',
          '## 检索命中（只能引用这里的文件与行号，且只写进 evidence）',
          evidence.length
            ? evidence.slice(0, 40).map((hit) => `${hit.relative}:${hit.line} — ${hit.text}`).join('\n')
            : '（无命中）',
          '',
          '## 待补充线索',
          missing.length ? missing.join('；') : '无',
          '',
          mode === 'followup' ? '本次要求：先追问缺失信息，replyText 控制在 60 字以内。' : '本次要求：给出可直接发送的答复。'
        ].join('\n'),
        maxTokens: 3000
      });
      structured = normalizeStructured(raw);
    } catch (caught) {
      degraded = true;
      error = caught instanceof Error ? caught.message : String(caught);
      this.logger.warn(`生成草稿失败：${error}`);
      structured = fallbackStructured({ item, facts, evidence, missing, mode });
    }

    const reply = clampReply(structured.replyText, mode);
    const draftId = randomUUID();
    this.store.run(
      `INSERT INTO drafts (id, case_id, kind, content, reply_text, internal_summary, evidence_json,
         missing_json, based_on_version, version, mode, ai_meta, status, sent_uid, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'ready', '', ?)`,
      draftId,
      caseId,
      mode === 'followup' ? 'followup' : 'answer',
      reply,
      reply,
      JSON.stringify(structured.internalSummary.slice(0, 3)),
      JSON.stringify(evidence.slice(0, 40)),
      JSON.stringify(structured.missing.slice(0, 3)),
      todo ? Number(todo.version || 1) : 0,
      mode,
      JSON.stringify({
        evidence: evidence.length,
        project: item.projectId,
        degraded,
        error,
        confidence: structured.confidence
      }),
      Date.now()
    );
    const context = { ...item.context, facts, evidence: evidence.slice(0, 60), claudeSections: claudeSections.sections, missing };
    this.store.run('UPDATE cases SET context_json = ?, status = ? WHERE id = ?', JSON.stringify(context), 'analyzed', caseId);
    if (todo) this.setAnalysisStatus(todo.id, 'ready', { draftId });
    this.store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      randomUUID(),
      'case.analyze',
      caseId,
      JSON.stringify({ evidence: evidence.length, project: item.projectId, mode, degraded }),
      'ok',
      'user',
      Date.now()
    );
    return { case: this.get(caseId), draft: this.getDraft(draftId), evidence, missing };
  }

  collectEvidence(item, project, facts) {
    const evidence = [];
    const missing = [];
    const roots = project ? layeredRoots(project) : [];
    const limit = Number(this.config.codeSearchLimit) || 60;
    const seen = new Set();
    const collect = (pattern, perPattern) => {
      if (!roots.length || !pattern) return;
      let result;
      try {
        result = searchCode(roots, { pattern, limit: perPattern });
      } catch {
        return;
      }
      for (const hit of result.hits || []) {
        const key = `${hit.file}:${hit.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        evidence.push(hit);
      }
    };
    const keywords = (facts.keywords || []).slice(0, 5);
    for (const keyword of keywords) {
      if (evidence.length >= limit) break;
      collect(keyword, Math.max(6, Math.ceil(limit / Math.max(keywords.length, 1))));
    }
    if (!evidence.length) collect(String(facts.rawText || '').replace(/\s+/g, ' ').slice(0, 40), 30);
    if (!evidence.length) {
      const rawText = String(facts.rawText || '');
      const hasLocation = Boolean((facts.urls || []).length || (facts.menus || []).length);
      const mentionsError = /报错|异常|错误|失败|500|堆栈|闪退/.test(rawText);
      const hasError = Boolean((facts.errors || []).length);
      const needs = [];
      if (!hasLocation) needs.push('具体页面地址或菜单路径');
      if (mentionsError && !hasError) needs.push('完整报错原文');
      if (needs.length) missing.push('代码检索没有命中，需要补充' + needs.join('和'));
    }
    if (!project) {
      missing.push('未识别所属项目：可到设置里给项目配置 members（人员），或在项目映射里补充关键词；也可以确认是淮安、临沂还是无锡');
    }
    return { evidence, missing };
  }

  /** 人工起草：不经过模型，直接给一个可编辑的起点。 */
  manualDraft(caseId, text = '') {
    const item = this.get(caseId);
    if (!item) throw new Error('Case 不存在');
    const todo = item.todoId ? this.store.get('SELECT * FROM todos WHERE id = ?', item.todoId) : null;
    const draftId = randomUUID();
    const reply = clampReply(String(text || ''), 'manual');
    this.store.run(
      `INSERT INTO drafts (id, case_id, kind, content, reply_text, internal_summary, evidence_json,
         missing_json, based_on_version, version, mode, ai_meta, status, sent_uid, created_at)
       VALUES (?, ?, 'answer', ?, ?, '[]', '[]', '[]', ?, 1, 'manual', '{}', 'ready', '', ?)`,
      draftId,
      caseId,
      reply,
      reply,
      todo ? Number(todo.version || 1) : 0,
      Date.now()
    );
    return this.getDraft(draftId);
  }

  /** 编辑草稿：每次保存递增 version，不覆盖正在编辑的其它版本。 */
  updateDraft(draftId, content) {
    const row = this.store.get('SELECT * FROM drafts WHERE id = ?', draftId);
    if (!row) throw new Error('草稿不存在');
    const text = String(content === undefined || content === null ? '' : content);
    this.store.run(
      'UPDATE drafts SET reply_text = ?, content = ?, version = ?, status = ? WHERE id = ?',
      text,
      text,
      Number(row.version || 1) + 1,
      'ready',
      draftId
    );
    return this.getDraft(draftId);
  }

  /** 重新生成 = 新版本，不覆盖人工编辑。 */
  appendDraft(caseId, structured, mode = 'answer') {
    const item = this.get(caseId);
    const todo = item && item.todoId ? this.store.get('SELECT * FROM todos WHERE id = ?', item.todoId) : null;
    const draftId = randomUUID();
    const reply = clampReply(structured.replyText || '', mode);
    this.store.run(
      `INSERT INTO drafts (id, case_id, kind, content, reply_text, internal_summary, evidence_json,
         missing_json, based_on_version, version, mode, ai_meta, status, sent_uid, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'ready', '', ?)`,
      draftId,
      caseId,
      mode === 'followup' ? 'followup' : 'answer',
      reply,
      reply,
      JSON.stringify((structured.internalSummary || []).slice(0, 3)),
      JSON.stringify((structured.evidence || []).slice(0, 40)),
      JSON.stringify((structured.missing || []).slice(0, 3)),
      todo ? Number(todo.version || 1) : 0,
      mode,
      JSON.stringify({ rewritten: true }),
      Date.now()
    );
    return this.getDraft(draftId);
  }

  /**
   * 发送成功后：草稿置为已发送。
   *
   * 排查会话中（investigating / pending_send / awaiting_reply）的事项保持"待处理"可见，
   * 由排查状态机接管，不再切 replied/waiting——否则用户会看到"发送后事项消失"。
   * 人工发出 pending_send 的追问时，排查状态推进到"等待回复"。
   */
  markDraftSent(draftId, messageUid) {
    this.store.run("UPDATE drafts SET status = 'sent', sent_uid = ? WHERE id = ?", messageUid, draftId);
    const row = this.store.get('SELECT * FROM drafts WHERE id = ?', draftId);
    if (!row) return null;
    const caseRow = this.store.get('SELECT * FROM cases WHERE id = ?', row.case_id);
    const investStatus = String((caseRow && caseRow.invest_status) || 'idle');
    const investActive = ['investigating', 'pending_send', 'awaiting_reply'].includes(investStatus);
    if (!investActive) {
      this.store.run("UPDATE cases SET status = 'replied' WHERE id = ?", row.case_id);
    } else if (investStatus === 'pending_send' && row.kind === 'followup') {
      this.store.run(
        "UPDATE cases SET invest_status = 'awaiting_reply', awaiting_since = ? WHERE id = ?",
        Date.now(),
        row.case_id
      );
    }
    if (caseRow && caseRow.todo_id) {
      const todo = this.store.get('SELECT * FROM todos WHERE id = ?', caseRow.todo_id);
      if (todo && todo.status !== 'done') {
        if (investActive) {
          // 排查中的事项留在主队列，只推进活动时间，不进"等待"页签
          this.store.run(
            `UPDATE todos SET needs_action_since = 0, analysis_status = 'ready',
               last_activity_at = ?, version = ?, updated_at = ? WHERE id = ?`,
            Date.now(),
            Number(todo.version || 1) + 1,
            Date.now(),
            todo.id
          );
        } else {
          this.store.run(
            `UPDATE todos SET status = 'waiting', needs_action_since = 0, analysis_status = 'ready',
               last_activity_at = ?, version = ?, updated_at = ? WHERE id = ?`,
            Date.now(),
            Number(todo.version || 1) + 1,
            Date.now(),
            todo.id
          );
        }
        this.store.run(
          'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
          randomUUID(),
          todo.id,
          'replied',
          JSON.stringify({ draftId, messageUid, source: 'panel', investStatus }),
          Date.now()
        );
      }
    }
    return this.getDraft(draftId);
  }

  setAnalysisStatus(todoId, status, extra = {}) {
    this.store.run('UPDATE todos SET analysis_status = ? WHERE id = ?', String(status), todoId);
    if (extra.draftId) {
      this.store.run(
        'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
        randomUUID(),
        todoId,
        'analysis',
        JSON.stringify({ status, ...extra }),
        Date.now()
      );
    }
  }

  /** 抽取实体（不依赖模型，保证稳定）。 */
  extractFacts(item) {
    const context = item.context || {};
    const messages = context.messages || [];
    const rawText = [item.title || '', context.lastMessage || '', ...messages.map((message) => message.text)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 6000);
    const errors = unique(
      (rawText.match(/(?:[A-Za-z_][A-Za-z0-9_.]*(?:Exception|Error))(?::\s*[^\n]{0,80})?/g) || []).map((value) => value.slice(0, 80))
    ).slice(0, 4);
    const classes = unique(
      (rawText.match(/\b[A-Z][A-Za-z0-9]{3,}(?:Service|ServiceImpl|Controller|Mapper|Dao|Action|Bean|Util|Entity|Handler|Listener)\b/g) || []).slice(0, 6)
    );
    const menus = unique(
      (rawText.match(/[\u4e00-\u9fa5]{2,8}(?:菜单|页面|模块|功能|按钮)/g) || []).slice(0, 6)
    );
    const tableNames = unique((rawText.match(/\bt_[a-z0-9_]{3,}|\bTable_?[A-Za-z0-9_]+/g) || []).slice(0, 4));
    const urls = unique((rawText.match(/https?:\/\/[^\s，。；]+/g) || []).slice(0, 3));
    const projectCodes = unique(
      (rawText.match(/\b(?:SDGP\d{6,}|26GC[A-Z]{2}\d{2,}|[A-Z]{2}\d{8,})\b/g) || []).slice(0, 4)
    );
    const env = /正式|生产/.test(rawText) ? '正式环境' : /测试|预发/.test(rawText) ? '测试环境' : '';
    return {
      rawText,
      errors,
      classes,
      menus,
      tableNames,
      urls,
      projectCodes,
      env,
      keywords: extractKeywords(rawText, { classes, errors, menus, tableNames })
    };
  }

  /**
   * 事项/会话的项目归属，返回 { project, source, memberLabel }。
   *
   * 优先级：项目配置的人员（会话里出现的人）> 事项已记录的按人员归属 > 会话标题与消息文本关键词。
   * 办理时用这里的结论决定三层代码检索范围，因此"人员配置即事实"。
   */
  resolveProjectFor({ conversation, text, todoRow } = {}) {
    const projects = this.config.projects || [];
    if (conversation) {
      const people = resolveProjectByPeople({
        projects,
        conversation,
        message: null,
        store: this.store,
        cache: this.memberCache
      });
      if (people) {
        return { project: people.project, source: 'member', memberLabel: people.memberLabel || '', detail: people.detail || '' };
      }
    }
    if (todoRow && String(todoRow.project_source || '') === 'member' && todoRow.project_id) {
      const kept = projects.find((entry) => entry.id === todoRow.project_id);
      if (kept) {
        return { project: kept, source: 'member', memberLabel: String(todoRow.project_member || ''), detail: '沿用事项归属' };
      }
    }
    const matched = matchProject(projects, text || '');
    if (matched) return { project: matched, source: 'text', memberLabel: '', detail: '文本匹配' };
    return { project: null, source: '', memberLabel: '', detail: '' };
  }

  /** 事项的来源消息（按时间升序），没有关系记录时回退到会话最近消息。 */
  todoMessages(todoId) {
    const rows = this.store.all(
      `SELECT m.message_uid AS uid, m.sender_name AS senderName, m.direction, m.content_text AS text, m.sent_time AS sentTime
       FROM todo_messages tm JOIN messages m ON m.message_uid = tm.message_uid
       WHERE tm.todo_id = ? ORDER BY m.sent_time DESC LIMIT 30`,
      todoId
    );
    if (rows.length) {
      return rows.reverse().map((row) => ({
        uid: row.uid,
        from: Number(row.direction) === 1 ? '我' : row.senderName || '',
        text: String(row.text || '').slice(0, 500),
        sentTime: row.sentTime
      }));
    }
    const todo = this.store.get('SELECT conversation_id FROM todos WHERE id = ?', todoId);
    return todo ? this.recentMessages(todo.conversation_id, 20) : [];
  }

  recentMessages(conversationId, limit = 20, aroundUid) {
    const rows = this.store.all(
      `SELECT message_uid AS uid, sender_name AS senderName, direction, content_text AS text, sent_time AS sentTime
       FROM messages WHERE conversation_id = ? ORDER BY sent_time DESC LIMIT ?`,
      conversationId,
      limit
    );
    return rows.reverse().map((row) => ({
      uid: row.uid,
      from: Number(row.direction) === 1 ? '我' : row.senderName || '',
      text: String(row.text || '').slice(0, 500),
      sentTime: row.sentTime
    }));
  }

  list(limit = 50) {
    const rows = this.store.all('SELECT * FROM cases ORDER BY created_at DESC LIMIT ?', Math.min(Number(limit) || 50, 200));
    return rows.map((row) => this.get(row.id));
  }
}

/** L2 会话卡片：身份 + 项目卡片 + 硬规则 + 任务事实（≤400 字）。 */
export function buildSessionCard({ item, project, facts, claudeSections, projectBasis }) {
  const writable = project ? writableModulesOf(project) : [];
  const lines = [
    `你正在处理一条来自即时通讯的问题事项：${item.title}`,
    '',
    project
      ? `项目：${project.name}（产品版本 ${versionOf(project)}）`
      : '项目：未识别（请根据消息内容判断，或询问对方）',
    project && projectBasis ? `归属依据：${projectBasis}` : '',
    project ? `代码层：项目层 ${project.repoProject}${writable.length ? `（仅可改 ${writable.join('、')}）` : ''}` : '',
    project && project.repoProvince ? `省版层 ${project.repoProvince}（只读）` : '',
    project && project.repoProduct ? `产品层 ${project.repoProduct}（只读）` : '',
    '',
    '硬规则：',
    '1. 引用代码必须给 文件:行号，找不到就说「未在项目中找到」，不得编造',
    '2. 项目层找不到就切省版、再切产品，三层都要看',
    '3. 禁止反编译 jar/class',
    '4. 修改仅限可改模块',
    '5. 需要更多项目约定时读取 CLAUDE.md 对应章节',
    '',
    `本次事实：${facts.rawText.replace(/\s+/g, ' ').slice(0, 300)}`
  ].filter(Boolean);
  return lines.join('\n').slice(0, 1600);
}

/** 项目归属依据的人话说明：让模型知道项目是配置事实而不是猜的。 */
export function projectBasisText(context) {
  const source = String((context && context.projectSource) || '');
  const member = String((context && context.projectMember) || '').trim();
  if (source === 'member') return member ? `按人员 ${member} 归属（配置事实，不要改判）` : '按人员归属（配置事实，不要改判）';
  if (source === 'text') return '按会话标题或消息关键词匹配，可能不准确';
  if (source === 'model') return '由模型根据消息内容判断';
  return '';
}

function versionOf(project) {
  const match = /BZBCODE[\\/](\d+(?:\.\d+)+)/.exec(String(project.repoProduct || ''));
  return match ? match[1] : '未知';
}

/** 三层检索根目录（项目层可写，省版/产品层只读）。 */
export function layeredRoots(project) {
  const roots = [];
  if (project.repoProject) roots.push({ label: 'project', path: project.repoProject, writable: true });
  if (project.repoProvince) roots.push({ label: 'province', path: project.repoProvince, writable: false });
  if (project.repoProduct) roots.push({ label: 'product', path: project.repoProduct, writable: false });
  return roots;
}

/**
 * 归一化模型输出：既接受新结构，也兼容模型直接返回一段纯文本。
 */
export function normalizeStructured(raw) {
  const value = raw && typeof raw === 'object' ? raw : null;
  const pickArray = (input) => (Array.isArray(input) ? input : []).map((item) => String(item || '')).filter(Boolean);
  const text =
    value && typeof value.replyText === 'string'
      ? value.replyText
      : value && typeof value.reply === 'string'
        ? value.reply
        : typeof raw === 'string'
          ? raw
          : '';
  return {
    replyText: stripReportHeadings(text),
    internalSummary: pickArray(value && (value.internalSummary || value.internal_summary || value.summaryList)),
    missing: pickArray(value && (value.missing || value.missingList)),
    confidence: Number((value && (value.confidence !== undefined ? value.confidence : 0.5)) || 0.5),
    followup: Boolean(value && value.followup)
  };
}

/** 去掉四段式标题与 Markdown 标记：这些不该出现在 IM 正文里。 */
export function stripReportHeadings(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/^\s*#{1,6}\s*/.test(line) && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(line))
    .map((line) => line.replace(/\*\*/g, '').replace(/`/g, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** 按模式截断到句子边界，绝不把 "## 问题判断" 这类结构自动发出去。 */
export function clampReply(text, mode) {
  const limit = REPLY_LIMIT[mode] || REPLY_LIMIT.answer;
  const clean = stripReportHeadings(text).replace(/\n{2,}/g, '\n').trim();
  if (clean.length <= limit) return clean;
  const sliced = clean.slice(0, limit);
  const lastStop = Math.max(
    sliced.lastIndexOf('。'),
    sliced.lastIndexOf('！'),
    sliced.lastIndexOf('？'),
    sliced.lastIndexOf('\n')
  );
  if (lastStop >= limit * 0.5) return sliced.slice(0, lastStop + 1).trim();
  return sliced.trim();
}

function fallbackStructured({ item, facts, evidence, missing, mode }) {
  const text = facts.rawText.replace(/\s+/g, ' ').trim();
  const ask = mode === 'followup' || missing.length;
  const replyText = ask
    ? `麻烦再补充一下${missing.slice(0, 2).join('和') || '具体页面地址和完整报错'}，我确认后回复你。`
    : `收到，我先按这个信息排查，稍后给你结论。`;
  return {
    replyText,
    internalSummary: [
      text.slice(0, 60) || '消息内容为空',
      evidence.length ? `代码命中 ${evidence.length} 处，可展开查看` : '代码检索没有命中',
      missing.length ? `待确认：${missing.join('、')}` : '暂无待确认项'
    ],
    missing,
    confidence: 0.3,
    followup: Boolean(ask)
  };
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

/** 从消息文本里抽检索关键词：英文标识优先，其次中文短语。 */
function extractKeywords(rawText, facts) {
  const STOP_CN = new Set([
    '这个', '那个', '什么', '怎么', '可以', '我们', '你们', '他们', '一下', '现在', '然后',
    '就是', '还是', '不是', '没有', '已经', '看看', '帮忙', '问题', '麻烦', '请问', '谢谢',
    '但是', '因为', '所以', '如果', '这样', '那样', '一个', '两个', '时候', '地方', '东西'
  ]);
  const STOP_EN = new Set([
    'http', 'https', 'com', 'cn', 'www', 'null', 'true', 'false', 'string', 'number',
    'error', 'exception', 'info', 'debug', 'java', 'class', 'test', 'main',
    'server', 'client', 'system', 'default', 'service', 'action', 'model', 'value',
    'public', 'private', 'return', 'import', 'spring', 'mysql', 'oracle', 'redis',
    'localhost', 'select', 'update', 'insert', 'table', 'data', 'user', 'name'
  ]);

  const english = unique(
    (rawText.match(/\b[A-Za-z][A-Za-z0-9_.-]{4,}\b/g) || [])
      .map((token) => token.replace(/[.-]+$/, ''))
      .filter((token) => !STOP_EN.has(token.toLowerCase()))
      .filter((token) => !/\.(com|cn|net|org|io|local)$/i.test(token))
      .filter((token) => !/^(fcs|rcbw)/i.test(token))
      .filter((token) => !/^(im|files?)\./i.test(token))
  );

  const chineseCounter = new Map();
  for (const token of rawText.match(/[\u4e00-\u9fa5]{2,6}/g) || []) {
    if (STOP_CN.has(token)) continue;
    if (token.length < 2) continue;
    chineseCounter.set(token, (chineseCounter.get(token) || 0) + 1);
  }
  const chinese = [...chineseCounter.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([token]) => token)
    .filter((token) => token.length >= 4)
    .filter((token) => !/^(先问|问下|你们|我们|他们|这个|那个|怎么|是不是|能不能|帮忙看)/.test(token));

  return unique([
    ...(facts.classes || []),
    ...(facts.tableNames || []),
    ...(facts.errors || []).map((item) => item.split(':')[0]),
    ...english,
    ...chinese
  ]).slice(0, 6);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
