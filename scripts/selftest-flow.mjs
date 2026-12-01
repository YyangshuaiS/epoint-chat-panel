/**
 * 端到端流程自检：消息 → 事项 → 草稿 → 发送。
 *
 * 用临时库 + mock 模型 + mock 客户端，验证 API 层的真实语义：
 *   分析建卡、原位生成短回复、版本保护、超长二次确认、发送后进入等待。
 *
 * 运行：node scripts/selftest-flow.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import { ItemEngine } from '../src/engine/item-engine.js';
import { TodoEngine } from '../src/engine/todo.js';
import { CaseRunner } from '../src/case/runner.js';
import { Sender } from '../src/send/sender.js';
import { createApi } from '../src/api/routes.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-flow-'));
const store = await openStore(join(dir, 'flow.db'));
const myUserId = 'u_me';
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', ?)", myUserId);

const config = {
  projects: [],
  historyWeakHours: 24,
  historyDirectHours: 72,
  idleExpireDays: 7,
  privateUnreadDelayMin: 15,
  privateReplyDelayMin: 30,
  codeSearchLimit: 10,
  followupTemplates: [],
  sensitiveWords: ['涉密'],
  autoFollowup: false,
  autoFollowupDailyLimit: 3,
  autoFollowupCooldownMin: 30
};

/** 模型：按 system 区分"事项决策"与"草稿生成"。 */
const llm = {
  calls: { item: 0, draft: 0 },
  available: () => true,
  selection: () => ({ provider: 'mock', model: 'mock' }),
  async completeJson(request) {
    if (String(request.system || '').includes('工作助理')) {
      this.calls.item += 1;
      const start = request.prompt.indexOf('[');
      const payload = JSON.parse(request.prompt.slice(start));
      return payload.map((item, index) => {
        const text = String(item.message.text || '');
        const first = item.candidates && item.candidates[0];
        // 同一问题的补充（"还是不行"）并入原事项；首次消息新建
        if (first && (text.includes('还是') || index > 0)) {
          return { index, decision: 'merge', todoId: first.id, confidence: 0.9 };
        }
        return {
          index,
          decision: 'new',
          title: '上传附件报 500',
          summary: text.slice(0, 80),
          category: 'bug',
          priority: 'normal',
          confidence: 0.9,
          requestIndex: 0
        };
      });
    }
    this.calls.draft += 1;
    return {
      replyText: '麻烦发一下具体页面地址和完整报错截图，我定位后回复你。',
      internalSummary: ['可能涉及附件上传配置', '当前缺少页面与报错信息'],
      missing: ['页面地址', '完整报错'],
      confidence: 0.62
    };
  }
};

const bridge = {
  async ping() { return { ok: true }; },
  async sendMessage(input) { return { ok: true, messageUId: 'sent-' + Date.now(), messageId: 1, sentTime: Date.now() }; },
  async history() { return { list: [], hasMore: false }; }
};
const syncer = { myUserId: () => myUserId, status: () => ({}), messageCount: () => 0, lastSyncAt: 0, running: false, async run() { return {}; } };
const logger = { info() {}, warn: (...args) => console.log('[warn]', ...args), error: (...args) => console.log('[error]', ...args) };
const items = new ItemEngine({ store, config, llm, logger, syncer });
const todo = new TodoEngine({ store, config, llm, logger, syncer, items });
const caseRunner = new CaseRunner({ store, config, llm, logger, syncer });
const sender = new Sender({ bridge, store, config, logger, caseRunner });
const evidenceRunner = new CaseRunner({
  store,
  config: { ...config, projects: [{ id: 'huaian', name: '淮安', repoProject: dir, repoProvince: null, repoProduct: null }] },
  llm,
  logger,
  syncer
});
const urlMissing = evidenceRunner.collectEvidence({}, { id: 'huaian', name: '淮安', repoProject: dir }, {
  keywords: ['申请发票'],
  rawText: '申请发票页面不显示信用代码，页面地址 https://example.com/fapiao ，申请发票页面',
  urls: ['https://example.com/fapiao'],
  errors: [],
  menus: ['申请发票']
});
const mockCtx = {
  get: (name) => (name === 'llm' ? {
    listProviders: () => [{ id: 'mock-provider', name: 'Mock 提供方' }],
    listModels: async (providerId) => (providerId === 'mock-provider' ? [{ id: 'mock-model', name: 'Mock 模型' }] : []),
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'none', name: 'none' }, { id: 'high', name: 'high' }] } })
  } : undefined)
};

const dispatch = createApi({
  ctx: mockCtx,
  config, store, bridge, syncer,
  digest: {}, items, todo, report: {}, caseRunner, sender, llm,
  patchStatus: async () => ({}), logger
});

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)));
}
async function api(op, args) {
  const result = await dispatch({ op, args: args || {} });
  if (!result.ok) throw new Error(op + ' 失败：' + result.error);
  return result.data;
}
check('已有页面地址时不再追问页面', urlMissing.missing.some((item) => item.includes('页面地址')), false);

// ---- 准备一条群消息 ----
const now = Date.now();
store.run(
  `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status, last_msg_time, updated_at)
   VALUES ('3_g1', 3, 'g1', '淮安项目组', 0, 0, 0, ?, ?)`,
  now, now
);
store.run(
  `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
     content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all, refer_user_id, synced_at)
   VALUES ('m0', 0, '3_g1', 'u1', '李工', 0, 'TextMessage', '{}', '页面地址 https://example.com/fapiao ，申请发票页面不显示信用代码', ?, 1, '{}', '', 0, '', ?)`,
  now - 7200 * 1000, now
);
store.run(
  "INSERT INTO message_analysis (message_uid, conversation_id, decision, created_at) VALUES ('m0', '3_g1', 'no_action', ?)",
  now
);
store.run(
  `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
     content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all, refer_user_id, synced_at)
   VALUES ('m1', 1, '3_g1', 'u1', '李工', 0, 'TextMessage', '{}', '@张工 上传附件报 500，看一下', ?, 1, '{}', ?, 0, '', ?)`,
  now - 3600 * 1000, myUserId, now
);

const scan = await api('scanTodos', {});
check('扫描新建 1 张事项', scan.created, 1);

const list = await api('listTodos', { status: 'open' });
check('主队列可见 1 条', list.length, 1);
const todoId = list[0].id;

const detail = await api('openTodo', { todoId: todoId });
check('详情带来源消息', detail.messages.length, 2);
check('详情包含历史页面地址', detail.messages.some((message) => message.text.includes('example.com/fapiao')), true);
check('详情默认没有草稿', detail.draft, null);

// ---- 原位办理：生成短回复 ----
const analyzed = await api('analyzeTodo', { todoId: todoId, mode: 'answer' });
check('生成草稿成功', Boolean(analyzed.draft && analyzed.draft.id), true);
check('正文是短回复', analyzed.draft.replyText, '麻烦发一下具体页面地址和完整报错截图，我定位后回复你。');
check('内部诊断独立存放', analyzed.draft.internalSummary.length, 2);
check('依据不进入正文', analyzed.draft.replyText.indexOf('http') < 0, true);
check('草稿记录事项版本', analyzed.draft.basedOnVersion >= 1, true);
const caseContext = store.get('SELECT context_json FROM cases WHERE id = ?', analyzed.case.id);
check('草稿上下文包含历史页面地址', caseContext.context_json.includes('example.com/fapiao'), true);
store.run("UPDATE cases SET context_json = '{\"messages\":[]}' WHERE id = ?", analyzed.case.id);
caseRunner.createFromTodo(todoId);
const refreshedCase = store.get('SELECT context_json FROM cases WHERE id = ?', analyzed.case.id);
check('复用旧 Case 时刷新历史上下文', refreshedCase.context_json.includes('example.com/fapiao'), true);

const draftId = analyzed.draft.id;
const draftVersion = analyzed.draft.version;

// ---- 编辑与版本保护 ----
const edited = await api('updateDraft', { draftId: draftId, replyText: '麻烦把页面地址和完整报错发我，我看下。' });
check('编辑后版本 +1', edited.version, draftVersion + 1);

const stale = await api('sendDraft', { draftId: draftId, confirm: true, basedOnVersion: 1 });
check('旧版本被拒绝', stale.code, 'STALE_DRAFT');

const tooLongText = '这是一段很长的回复。'.repeat(30);
await api('updateDraft', { draftId: draftId, replyText: tooLongText });
const longIssue = await api('sendDraft', { draftId: draftId, confirm: true });
check('超长正文要求二次确认', longIssue.code, 'TOO_LONG');
check('超长时未发送', longIssue.ok, false);

// ---- 正常发送 ----
const current = await api('getCase', { caseId: analyzed.case.id });
const currentDraft = current.drafts[0];
await api('updateDraft', { draftId: draftId, replyText: '麻烦发一下页面地址和完整报错截图，我定位后回复你。' });
const sent = await api('sendDraft', { draftId: draftId, confirm: true, basedOnVersion: (await api('getCase', { caseId: analyzed.case.id })).drafts[0].version });
check('发送成功', sent.ok, true);

const afterSend = await api('openTodo', { todoId: todoId });
check('发送后事项进入等待', afterSend.todo.status, 'waiting');
check('发送后记录回执消息号', Boolean(afterSend.draft.sentUid), true);

// ---- 事项有新消息 → 草稿过期 ----
store.run(
  `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
     content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all, refer_user_id, synced_at)
   VALUES ('m2', 2, '3_g1', 'u1', '李工', 0, 'TextMessage', '{}', '还是不行，页面地址是 /upload/list', ?, 1, '{}', '', 0, '', ?)`,
  now, now
);
await api('scanTodos', {});
const woke = await api('openTodo', { todoId: todoId });
check('对方回复唤醒事项', woke.todo.status, 'open');
check('事项版本已增加', woke.todo.version > 1, true);

const staleTodo = await api('sendDraft', { draftId: draftId, confirm: true });
check('事项版本变化时拦截', staleTodo.code, 'STALE_TODO');

const forced = await api('sendDraft', { draftId: draftId, confirm: true, acceptStale: true });
check('人工确认后可发送', forced.ok, true);

// ---- 稍后 / 完成 / 恢复 ----
const snoozed = await api('snoozeTodo', { todoId: todoId, minutes: 30 });
check('稍后状态', snoozed.status, 'snoozed');
const restored = await api('restoreTodo', { todoId: todoId });
check('恢复状态', restored.status, 'open');
const completed = await api('completeTodo', { todoId: todoId });
check('完成状态', completed.status, 'done');

// ---- 关注摘要 ----
const attention = await api('attention', { days: 3 });
check('关注摘要可用', Array.isArray(attention), true);

// ---- 配置项：读取与保存（换机器的主要入口）----
const settings = await api('getSettings', {});
check('设置返回字段元数据', Array.isArray(settings.fields) && settings.fields.length > 20, true);
check('设置返回当前值', typeof settings.values.historyWeakHours, 'number');
check('设置返回生效路径', typeof settings.paths.dbPath, 'string');

const saved = await api('updateConfig', { values: { privateUnreadDelayMin: 20, evilField: 1 } });
check('合法配置写入成功', saved.applied.privateUnreadDelayMin, 20);
check('配置对象已更新', config.privateUnreadDelayMin, 20);
check('白名单外字段被忽略', saved.applied.evilField, undefined);
const after = await api('getSettings', {});
check('再次读取拿到新值', after.values.privateUnreadDelayMin, 20);

const catalog = await api('llmCatalog', {});
check('模型目录返回提供方', catalog.groups.length, 1);
check('模型目录返回模型 id', catalog.groups[0].models[0].id, 'mock-model');
check('模型目录带推理档位', catalog.groups[0].models[0].efforts.length, 2);

const rejected = await dispatch({ op: 'updateConfig', args: { values: { mcpPort: 'abc' } } });
check('非法数字被拒绝', Boolean(rejected.data && rejected.data.ok), false);

console.log('共 ' + failures + ' 项失败');

store.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
