/**
 * 办理工作台（需求文档 5.3 / 6.6）。
 *
 * 三层上下文装配：
 *   L1 配置层：项目注册表（路径、CLAUDE.md、可写模块）—— 只在 Host 内部用，不进提示词；
 *   L2 会话卡片：身份 + 项目卡片 + 硬规则 + 任务事实（≤400 字）；
 *   L3 按需工具：project_context / 代码检索 —— 由分析流程主动调用。
 */
import { randomUUID } from 'node:crypto';
import { readClaudeSections, readClaudeSection, searchCode } from './code-search.js';
import { matchProject, writableModulesOf } from '../config.js';

const DRAFT_SYSTEM = `你是新点公共资源交易系统的开发助手，正在处理一条来自即时通讯的问题。
你必须遵守：
1. 引用代码必须给出「文件:行号」，文件与行号必须来自给你的检索结果；检索结果里没有的内容不要写
2. 找不到依据时明确写「未在项目中找到」，不得推测或编造类名、方法名、行号
3. 项目层找不到就考虑省版层、产品层，三层都看
4. 禁止建议反编译 jar/class
5. 结论要具体到可执行的处理动作

输出四段，用 Markdown：
## 问题判断
一到两句，说明这是什么问题、影响范围。
## 依据
用列表给出代码位置与关键片段，每条格式「文件:行号 — 说明」。
## 建议处理
按步骤给出处理动作，最多 5 步。
## 待确认项
信息不足时列出需要对方补充的点；信息足够时写「无」。
不要输出 JSON，不要输出四段以外的内容。`;

export class CaseRunner {
  constructor({ store, config, llm, logger, syncer }) {
    this.store = store;
    this.config = config;
    this.llm = llm;
    this.logger = logger;
    this.syncer = syncer;
  }

  /** 由待办创建 Case。 */
  createFromTodo(todoId) {
    const todoRow = this.store.get('SELECT * FROM todos WHERE id = ?', todoId);
    if (!todoRow) throw new Error('待办不存在');
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', todoRow.conversation_id);
    const messages = this.recentMessages(todoRow.conversation_id, 20);
    const project = this.locateProject(`${todoRow.title} ${todoRow.summary} ${conversation ? conversation.title : ''}`);
    const id = randomUUID();
    const context = {
      source: 'todo',
      todoId,
      conversationId: todoRow.conversation_id,
      conversationTitle: conversation ? conversation.title : '',
      projectId: project ? project.id : todoRow.project_id || '',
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
    this.store.run("UPDATE todos SET status = 'in_progress', updated_at = ? WHERE id = ?", Date.now(), todoId);
    return this.get(id);
  }

  /** 由会话直接创建 Case（消息整理页也能去办理）。 */
  createFromConversation({ conversationId, messageUid }) {
    const conversation = this.store.get('SELECT * FROM conversations WHERE id = ?', conversationId);
    if (!conversation) throw new Error('会话不存在');
    const messages = this.recentMessages(conversationId, 20, messageUid);
    const last = messages.length ? messages[messages.length - 1] : null;
    const title = String((last && last.text) || conversation.title || '办理').slice(0, 40);
    const project = this.locateProject(`${title} ${conversation.title}`);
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
      drafts: drafts.map((draft) => ({
        id: draft.id,
        kind: draft.kind,
        content: draft.content,
        aiMeta: safeJson(draft.ai_meta) || {},
        status: draft.status,
        sentUid: draft.sent_uid,
        createdAt: draft.created_at
      }))
    };
  }

  /** 分析并生成草稿。 */
  async analyze(caseId) {
    const item = this.get(caseId);
    if (!item) throw new Error('Case 不存在');
    const project = (this.config.projects || []).find((entry) => entry.id === item.projectId) || null;
    const evidence = [];
    const missing = [];
    const facts = this.extractFacts(item);
    const claudeSections = project && project.claudeMdPath ? readClaudeSections(project.claudeMdPath) : { exists: false, sections: [] };

    // 检索关键词：类名、报错、菜单、表名，外加从消息里抽出的英文标识与中文短语
    const roots = project ? layeredRoots(project) : [];
    const limit = Number(this.config.codeSearchLimit) || 60;
    const seen = new Set();
    const collect = (pattern, perPattern) => {
      if (!roots.length || !pattern) return;
      const result = searchCode(roots, { pattern, limit: perPattern });
      for (const hit of result.hits) {
        const key = `${hit.file}:${hit.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        evidence.push(hit);
      }
    };
    const keywords = (facts.keywords || []).slice(0, 5);
    for (const keyword of keywords) {
      if (evidence.length >= limit) break;
      collect(keyword, Math.max(6, Math.ceil(limit / keywords.length)));
    }
    if (!evidence.length) {
      // 兜底：用消息原文片段再试一次
      collect(facts.rawText.replace(/\s+/g, ' ').slice(0, 40), 30);
    }
    if (!evidence.length) missing.push('代码检索没有命中，需要对方补充页面地址或报错原文');
    if (!project) missing.push('未能判断所属项目，请确认是淮安、临沂还是无锡');

    const card = buildSessionCard({ item, project, facts, claudeSections });
    let content = '';
    let meta = { evidence: evidence.length, project: item.projectId, missing };
    try {
      content = await this.llm.complete({
        system: DRAFT_SYSTEM,
        prompt: [
          card,
          '',
          '## 项目约定章节索引',
          claudeSections.exists
            ? claudeSections.sections.map((section) => `- ${section.title}：${section.summary}`).join('\n')
            : '（未找到项目 CLAUDE.md）',
          '',
          '## 检索命中（只能引用这里的文件与行号）',
          evidence.length
            ? evidence
                .slice(0, 40)
                .map((hit) => `${hit.relative}:${hit.line} — ${hit.text}`)
                .join('\n')
            : '（无命中）',
          '',
          '## 待补充线索',
          missing.length ? missing.join('；') : '无'
        ].join('\n'),
        maxTokens: 5000
      });
    } catch (error) {
      this.logger.warn(`生成草稿失败：${error instanceof Error ? error.message : String(error)}`);
      content = fallbackDraft(item, facts, evidence, missing, claudeSections);
      meta = { ...meta, degraded: true, error: error instanceof Error ? error.message : String(error) };
    }

    const draftId = randomUUID();
    this.store.run(
      'INSERT INTO drafts (id, case_id, kind, content, ai_meta, status, sent_uid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      draftId,
      caseId,
      'answer',
      content,
      JSON.stringify(meta),
      'ready',
      '',
      Date.now()
    );
    const context = { ...item.context, facts, evidence: evidence.slice(0, 60), claudeSections: claudeSections.sections, missing };
    this.store.run('UPDATE cases SET context_json = ?, status = ? WHERE id = ?', JSON.stringify(context), 'analyzed', caseId);
    this.store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      randomUUID(),
      'case.analyze',
      caseId,
      JSON.stringify({ evidence: evidence.length, project: item.projectId }),
      'ok',
      'user',
      Date.now()
    );
    return { case: this.get(caseId), draft: this.getDraft(draftId), evidence, missing };
  }

  getDraft(draftId) {
    const row = this.store.get('SELECT * FROM drafts WHERE id = ?', draftId);
    if (!row) return null;
    return {
      id: row.id,
      caseId: row.case_id,
      kind: row.kind,
      content: row.content,
      aiMeta: safeJson(row.ai_meta) || {},
      status: row.status,
      sentUid: row.sent_uid,
      createdAt: row.created_at
    };
  }

  updateDraft(draftId, content) {
    const row = this.store.get('SELECT * FROM drafts WHERE id = ?', draftId);
    if (!row) throw new Error('草稿不存在');
    this.store.run('UPDATE drafts SET content = ? WHERE id = ?', String(content), draftId);
    return this.getDraft(draftId);
  }

  markDraftSent(draftId, messageUid) {
    this.store.run("UPDATE drafts SET status = 'sent', sent_uid = ? WHERE id = ?", messageUid, draftId);
    const row = this.store.get('SELECT * FROM drafts WHERE id = ?', draftId);
    if (row) {
      const caseRow = this.store.get('SELECT * FROM cases WHERE id = ?', row.case_id);
      this.store.run("UPDATE cases SET status = 'replied' WHERE id = ?", row.case_id);
      // 状态机：待办从 in_progress 走到 replied，等对方补充后再转 follow_up
      if (caseRow && caseRow.todo_id) {
        this.store.run(
          "UPDATE todos SET status = 'replied', updated_at = ? WHERE id = ? AND status IN ('new','in_progress','follow_up')",
          Date.now(),
          caseRow.todo_id
        );
      }
    }
    return this.getDraft(draftId);
  }

  /** 抽取实体（不依赖模型，保证稳定）。 */
  extractFacts(item) {
    const context = item.context || {};
    const messages = context.messages || [];
    // 标题与待办摘要往往比"会话最近 20 条"更贴近问题本身，必须一起参与抽取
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
    return { rawText, errors, classes, menus, tableNames, urls, projectCodes, env, keywords: extractKeywords(rawText, { classes, errors, menus, tableNames }) };
  }

  locateProject(text) {
    return matchProject(this.config.projects, text);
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

  /** 列出 Case。 */
  list(limit = 50) {
    const rows = this.store.all('SELECT * FROM cases ORDER BY created_at DESC LIMIT ?', Math.min(Number(limit) || 50, 200));
    return rows.map((row) => this.get(row.id));
  }
}

/** L2 会话卡片：身份 + 项目卡片 + 5 条硬规则 + 任务事实（≤400 字）。 */
export function buildSessionCard({ item, project, facts, claudeSections }) {
  const writable = project ? writableModulesOf(project) : [];
  const lines = [
    `你正在处理一条来自即时通讯的问题待办：${item.title}`,
    '',
    project
      ? `项目：${project.name}（产品版本 ${versionOf(project)}）`
      : '项目：未识别（请根据消息内容判断，或询问对方）',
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

function fallbackDraft(item, facts, evidence, missing, claudeSections) {
  const lines = ['## 问题判断', facts.rawText.replace(/\s+/g, ' ').slice(0, 120) || '（消息内容为空）', '', '## 依据'];
  if (evidence.length) {
    for (const hit of evidence.slice(0, 10)) lines.push(`- ${hit.relative}:${hit.line} — ${hit.text}`);
  } else {
    lines.push('- 未在项目中找到直接依据');
  }
  lines.push('', '## 建议处理', '1. 补充定位信息后按报错栈回溯对应服务', '2. 确认问题环境与复现路径', '', '## 待确认项');
  lines.push(missing.length ? missing.map((value) => `- ${value}`).join('\n') : '- 无');
  return lines.join('\n');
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
      // 过滤域名、文件服务路径等噪声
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
    // 口语化短句对代码检索没有意义，只保留 4 字以上的名词性片段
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
