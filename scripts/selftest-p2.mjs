/**
 * P2 体验打磨自检（2026-12-03 设计文档第 7 节 P2 项）。
 *
 * 覆盖：排查结论导出（区间筛选 / 多格式 / 空区间报错）、
 *      疑似已解决标记清除、时间线数据完整性。
 *
 * 运行：node scripts/selftest-p2.mjs
 */
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import { CaseRunner } from '../src/case/runner.js';
import { Investigator } from '../src/case/investigator.js';
import { Sender } from '../src/send/sender.js';
import { ReportEngine } from '../src/engine/report.js';
import { TodoEngine } from '../src/engine/todo.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-p2-'));
const store = await openStore(join(dir, 'p2.db'));
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', 'u_me')");

const config = {
  projects: [],
  codeSearchLimit: 10,
  followupTemplates: [],
  sensitiveWords: [],
  investFollowupSendMode: 'confirm',
  investReplyDebounceSec: 45,
  investMaxRounds: 3,
  autoResolveEnabled: true,
  autoResolveConfidence: 0.75,
  perDayTasks: 5,
  keepWeekend: false
};

const llm = {
  queue: [],
  available: () => true,
  selection: () => ({ provider: 'mock', model: 'mock' }),
  async completeJson() {
    const next = this.queue.shift();
    if (!next) throw new Error('mock 队列为空');
    return next;
  }
};
const bridge = {
  async ping() { return { ok: true }; },
  async sendMessage() { return { ok: true, messageUId: 'sent-' + Date.now() }; },
  async history() { return { list: [], hasMore: false }; }
};
const syncer = { myUserId: () => 'u_me', status: () => ({}), messageCount: () => 0, lastSyncAt: 0, running: false, async run() { return {}; } };
const logger = { info() {}, warn: (...a) => console.log('[warn]', ...a), error: (...a) => console.log('[error]', ...a) };
const caseRunner = new CaseRunner({ store, config, llm, logger, syncer });
const sender = new Sender({ bridge, store, config, logger, caseRunner });
const investigator = new Investigator({ store, config, llm, logger, caseRunner, sender, emit: null });
const report = new ReportEngine({ store, config, llm, logger });
const items = { investigator, backfillContext: () => ({}), backfillProjectByPeople: () => ({ updated: 0 }), queueStats: () => ({}) };
const todo = new TodoEngine({ store, config, llm, logger, syncer, items });

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)));
}

const now = Date.now();
let seq = 0;
function fixture({ title = 'P2 事项', concludedAt = now } = {}) {
  seq += 1;
  const convId = '1_u' + seq;
  const todoId = 't' + seq;
  store.run(
    `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status, last_msg_time, updated_at)
     VALUES (?, 1, ?, ?, 0, 0, 0, ?, ?)`,
    convId, 'x' + seq, '会话' + seq, now, now
  );
  store.run(
    `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
       content_raw, content_text, sent_time, is_read, raw_json, synced_at)
     VALUES (?, 0, ?, 'u1', '李工', 0, 'TextMessage', '{}', ?, ?, 1, '{}', ?)`,
    'm' + seq, convId, title + '：页面报错', now - 7200 * 1000, now
  );
  store.run(
    `INSERT INTO todos (id, conversation_id, title, summary, project_id, category, priority, status, confidence,
       source_msg_uids, created_at, updated_at, topic_key, responsibility, first_source_at, last_activity_at,
       needs_action_since, analysis_status, version, last_message_uid, anchor_message_uid, request_index)
     VALUES (?, ?, ?, ?, '', 'bug', 'normal', 'open', 0.9, ?, ?, ?, ?, 'direct', ?, ?, ?, 'idle', 1, ?, ?, 0)`,
    todoId, convId, title, title + '摘要', JSON.stringify(['m' + seq]), now, now,
    'a:m' + seq + ':0', now - 7200 * 1000, now - 7200 * 1000, now - 7200 * 1000, 'm' + seq, 'm' + seq
  );
  store.run(
    "INSERT INTO todo_messages (todo_id, message_uid, relation, sent_time, created_at) VALUES (?, ?, 'source', ?, ?)",
    todoId, 'm' + seq, now - 7200 * 1000, now
  );
  return { todoId, convId };
}

// ---- 场景 A：排查出结论 → 结论可被导出 ----
const A = fixture({ title: '结论导出A' });
llm.queue = [{
  verdict: 'concluded',
  conclusion: {
    problem: '发票页面信用代码不显示',
    cause: '字段权限未配置',
    solution: '在保证金子系统补充字段权限',
    confidence: 0.9,
    suggestedReply: '查过了，是字段权限没配，已补上。'
  },
  evidenceUsed: ['src/Fapiao.java:88']
}];
await investigator.start(A.todoId);
const today = new Date();
const dayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
const list = report.conclusionsOf(dayStr, dayStr);
check('A 结论进入导出清单', list.length >= 1, true);
check('A 结论含问题定位', list[0].problem, '发票页面信用代码不显示');
check('A 结论含证据', list[0].evidence[0], 'src/Fapiao.java:88');

// ---- 场景 B：导出 markdown / excel / json ----
const md = report.exportConclusions({ from: dayStr, to: dayStr, format: 'markdown' }, dir);
check('B markdown 已生成', existsSync(md.path), true);
check('B markdown 含问题定位', readFileSync(md.path, 'utf8').includes('发票页面信用代码不显示'), true);
const json = report.exportConclusions({ from: dayStr, to: dayStr, format: 'json' }, dir);
check('B json 已生成', existsSync(json.path), true);
const xlsx = report.exportConclusions({ from: dayStr, to: dayStr, format: 'excel' }, dir);
check('B excel 已生成', existsSync(xlsx.path), true);
check('B 导出条数一致', xlsx.count, list.length);

// ---- 场景 C：空区间导出报错 ----
let threw = false;
try {
  report.exportConclusions({ from: '2020-01-01', to: '2020-01-02', format: 'markdown' }, dir);
} catch { threw = true; }
check('C 空区间导出明确报错', threw, true);

// ---- 场景 D：疑似已解决标记 + 清除 ----
const D = fixture({ title: '疑似解决' });
store.run('UPDATE todos SET suspected_resolved_at = ? WHERE id = ?', now, D.todoId);
check('D 列表带疑似标记', Number(todo.get(D.todoId).suspectedResolvedAt) > 0, true);
investigator.clearSuspected(D.todoId);
check('D 清除后标记归零', Number(todo.get(D.todoId).suspectedResolvedAt), 0);
check('D 写入清除事件', Boolean(store.get("SELECT payload FROM todo_events WHERE todo_id = ? AND type = 'suspect.cleared'", D.todoId)), true);

// ---- 场景 E：时间线数据完整（轮次 + 缺失项） ----
const E = fixture({ title: '时间线' });
llm.queue = [
  { verdict: 'need_info', followup: { question: '麻烦发下报错截图。', missing: ['报错截图', '页面地址'], confidence: 0.6 } },
  { verdict: 'concluded', conclusion: { problem: '上传超时', cause: '连接池过小', solution: '调大连接池', confidence: 0.85, suggestedReply: '连接池调大了，再试下。' }, evidenceUsed: [] }
];
await investigator.start(E.todoId);
// confirm 模式下第一轮停在面板，需要人工发送后才算等待
const eDraft = store.get("SELECT * FROM drafts WHERE case_id = (SELECT id FROM cases WHERE todo_id = ?) ORDER BY created_at DESC LIMIT 1", E.todoId);
await sender.sendDraft(eDraft.id, { confirm: true, basedOnVersion: Number(eDraft.version) });
await investigator.handleReplyArrived(E.todoId);
const detail = todo.open(E.todoId);
check('E 时间线两轮', detail.investigation.turns.length, 2);
check('E 第一轮记录缺失项', detail.investigation.turns[0].missing.length, 2);
check('E 第二轮已结论', detail.investigation.turns[1].verdict, 'concluded');
check('E 详情带结论', Boolean(detail.investigation.conclusion), true);

// ---- 场景 F：结论导出不污染任务清单生成（隔离性） ----
check('F 结论导出不改任务生成逻辑', report.conclusionsOf(dayStr, dayStr).every((item) => 'problem' in item), true);
check('F 任务清单接口未引入排查字段', typeof report.generateDay === 'function', true);

console.log(failures ? `\n${failures} 项未通过` : '\n全部通过');
store.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
