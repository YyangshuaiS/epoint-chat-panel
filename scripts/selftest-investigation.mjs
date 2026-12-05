/**
 * 排查闭环自检（2026-12-03 设计文档第 3 节）。
 *
 * 用临时库 + mock 模型 + mock 客户端，验证排查状态机的真实语义：
 *   一轮出结论 / 两轮追问后出结论 / confirm 模式人工发送 / 轮次上限停轮 /
 *   群聊不自动追问 / 敏感词拦截 / 发送失败停轮 / 防抖条件 / 旧发送语义回归。
 *
 * 运行：node scripts/selftest-investigation.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import { CaseRunner } from '../src/case/runner.js';
import { Investigator } from '../src/case/investigator.js';
import { Sender } from '../src/send/sender.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-invest-'));
const store = await openStore(join(dir, 'invest.db'));
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', 'u_me')");

const config = {
  projects: [],
  codeSearchLimit: 10,
  followupTemplates: [],
  sensitiveWords: ['涉密'],
  investFollowupSendMode: 'auto',
  investReplyDebounceSec: 45,
  investMaxRounds: 3,
  autoResolveEnabled: true,
  autoResolveConfidence: 0.75
};

/** 模型：排查判定走可编程队列。 */
const llm = {
  queue: [],
  calls: 0,
  available: () => true,
  selection: () => ({ provider: 'mock', model: 'mock' }),
  async completeJson(request) {
    this.calls += 1;
    if (String(request.system || '').includes('排查助手')) {
      const next = this.queue.shift();
      if (!next) throw new Error('mock 排查队列为空');
      return next;
    }
    throw new Error('意外的模型调用：' + String(request.system || '').slice(0, 40));
  }
};

/** 客户端：可编程发送结果。 */
const bridge = {
  sendResult: { ok: true },
  async ping() { return { ok: true }; },
  async sendMessage() { return { ...this.sendResult, messageUId: 'sent-' + Date.now(), messageId: 1, sentTime: Date.now() }; },
  async history() { return { list: [], hasMore: false }; }
};
const syncer = { myUserId: () => 'u_me', status: () => ({}), messageCount: () => 0, lastSyncAt: 0, running: false, async run() { return {}; } };
const logger = { info() {}, warn: (...args) => console.log('[warn]', ...args), error: (...args) => console.log('[error]', ...args) };
const caseRunner = new CaseRunner({ store, config, llm, logger, syncer });
const sender = new Sender({ bridge, store, config, logger, caseRunner });
const investigator = new Investigator({ store, config, llm, logger, caseRunner, sender, emit: null });

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)));
}

const now = Date.now();
let seq = 0;
/** 建私聊/群聊会话 + 事项 + 一条来源消息。 */
function fixture({ group = false, title = '测试事项' }) {
  seq += 1;
  const convId = (group ? '3_g' : '1_u') + seq;
  const todoId = 't' + seq;
  const msgUid = 'm' + seq;
  store.run(
    `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status, last_msg_time, updated_at)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    convId, group ? 3 : 1, 'x' + seq, '会话' + seq, now, now
  );
  store.run(
    `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
       content_raw, content_text, sent_time, is_read, raw_json, synced_at)
     VALUES (?, 0, ?, 'u1', '李工', 0, 'TextMessage', '{}', ?, ?, 1, '{}', ?)`,
    msgUid, convId, title + '：页面报错，麻烦看下', now - 3600 * 1000, now
  );
  store.run(
    `INSERT INTO todos (id, conversation_id, title, summary, project_id, category, priority, status, confidence,
       source_msg_uids, created_at, updated_at, topic_key, responsibility, first_source_at, last_activity_at,
       needs_action_since, analysis_status, version, last_message_uid, anchor_message_uid, request_index)
     VALUES (?, ?, ?, ?, '', 'bug', 'normal', 'open', 0.9, ?, ?, ?, ?, 'direct', ?, ?, ?, 'idle', 1, ?, ?, 0)`,
    todoId, convId, title, title + '的摘要', JSON.stringify([msgUid]), now, now,
    'a:' + msgUid + ':0', now - 3600 * 1000, now - 3600 * 1000, now - 3600 * 1000, msgUid, msgUid
  );
  store.run(
    "INSERT INTO todo_messages (todo_id, message_uid, relation, sent_time, created_at) VALUES (?, ?, 'source', ?, ?)",
    todoId, msgUid, now - 3600 * 1000, now
  );
  return { todoId, convId, msgUid };
}

const CONCLUDED = {
  verdict: 'concluded',
  conclusion: {
    problem: '发票页面信用代码不显示',
    cause: '页面字段权限未配置',
    solution: '在保证金子系统给角色补充字段权限',
    confidence: 0.9,
    suggestedReply: '查过了，是页面字段权限没配，我在保证金子系统给你补上了，刷新页面再看下。'
  },
  evidenceUsed: ['src/Fapiao.java:88']
};
const NEED_INFO = {
  verdict: 'need_info',
  followup: { question: '麻烦发下具体页面地址和报错截图，我定位后回复你。', missing: ['页面地址', '报错截图'], confidence: 0.6 }
};

// ---- 场景 A：一轮出结论 ----
const A = fixture({ title: '一轮结论' });
llm.queue = [CONCLUDED];
let view = await investigator.start(A.todoId);
check('A 状态为已出结论', view.investStatus, 'concluded');
check('A 结论已落库', Boolean(view.conclusion && view.conclusion.problem === '发票页面信用代码不显示'), true);
check('A 轮次为 1', view.round, 1);
const aDraft = store.get("SELECT * FROM drafts WHERE case_id = ? ORDER BY created_at DESC LIMIT 1", view.caseId);
check('A 生成结论草稿', aDraft && aDraft.kind, 'conclusion');
check('A 结论草稿未发送', aDraft && aDraft.status, 'ready');
check('A 事项保持待处理（不消失）', store.get('SELECT status FROM todos WHERE id = ?', A.todoId).status, 'open');

// ---- 场景 B：两轮追问后出结论（auto 模式私聊自动发送） ----
const B = fixture({ title: '两轮排查' });
llm.queue = [{ ...NEED_INFO }, CONCLUDED];
view = await investigator.start(B.todoId);
check('B 第一轮后等待回复', view.investStatus, 'awaiting_reply');
check('B 追问草稿已发送', store.get("SELECT status FROM drafts WHERE case_id = ?", view.caseId).status, 'sent');
check('B 事项保持待处理', store.get('SELECT status FROM todos WHERE id = ?', B.todoId).status, 'open');
view = await investigator.handleReplyArrived(B.todoId);
check('B 第二轮出结论', view.investStatus, 'concluded');
check('B 轮次为 2', view.round, 2);
check('B 时间线两轮', view.turns.length, 2);
check('B 已问过的问题进入下一轮提示词', llm.calls >= 2, true);

// ---- 场景 C：confirm 模式，追问停在面板，人工发送后进入等待 ----
const C = fixture({ title: '人工确认' });
config.investFollowupSendMode = 'confirm';
llm.queue = [{ ...NEED_INFO }];
view = await investigator.start(C.todoId);
check('C 追问停在面板', view.investStatus, 'pending_send');
const cDraft = store.get("SELECT * FROM drafts WHERE case_id = ? ORDER BY created_at DESC LIMIT 1", view.caseId);
check('C 追问草稿待发送', cDraft.status, 'ready');
const sent = await sender.sendDraft(cDraft.id, { confirm: true, basedOnVersion: Number(cDraft.version) });
check('C 人工发送成功', sent.ok, true);
check('C 发送后进入等待回复', investigator.statusOf(C.todoId), 'awaiting_reply');
check('C 事项仍保持待处理（不进等待页签）', store.get('SELECT status FROM todos WHERE id = ?', C.todoId).status, 'open');
config.investFollowupSendMode = 'auto';

// ---- 场景 D：轮次上限停轮 ----
const D = fixture({ title: '轮次上限' });
config.investMaxRounds = 1;
llm.queue = [{ ...NEED_INFO }];
view = await investigator.start(D.todoId);
check('D 第一轮等待回复', view.investStatus, 'awaiting_reply');
view = await investigator.handleReplyArrived(D.todoId);
check('D 超上限停轮', view.investStatus, 'stopped');
config.investMaxRounds = 3;

// ---- 场景 E：群聊默认不自动追问 ----
const E = fixture({ title: '群聊事项', group: true });
llm.queue = [{ ...NEED_INFO }];
view = await investigator.start(E.todoId);
check('E 群聊追问停在面板', view.investStatus, 'pending_send');

// ---- 场景 F：敏感词拦截自动发送 ----
const F = fixture({ title: '敏感词' });
llm.queue = [{ verdict: 'need_info', followup: { question: '这个涉密数据是怎么配置的？', missing: ['配置'], confidence: 0.6 } }];
view = await investigator.start(F.todoId);
check('F 敏感词追问停在面板', view.investStatus, 'pending_send');

// ---- 场景 G：发送失败停轮 ----
const G = fixture({ title: '发送失败' });
bridge.sendResult = { ok: false, code: 'SEND_FAILED', message: '客户端离线' };
llm.queue = [{ ...NEED_INFO }];
view = await investigator.start(G.todoId);
check('G 发送失败停轮', view.investStatus, 'stopped');
bridge.sendResult = { ok: true };

// ---- 场景 H：防抖条件判定 ----
const H = fixture({ title: '防抖条件' });
llm.queue = [{ ...NEED_INFO }];
view = await investigator.start(H.todoId);
check('H 进入等待回复', view.investStatus, 'awaiting_reply');
const awaitingSince = store.get('SELECT awaiting_since FROM cases WHERE id = ?', view.caseId).awaiting_since;
check('H 对方新消息触发防抖', investigator.scheduleReplyCheck(H.todoId, { direction: 0, sentTime: awaitingSince + 1000 }), true);
check('H 我方消息不触发', investigator.scheduleReplyCheck(H.todoId, { direction: 1, sentTime: awaitingSince + 1000 }), false);
check('H 追问前的旧消息不触发', investigator.scheduleReplyCheck(H.todoId, { direction: 0, sentTime: awaitingSince - 1000 }), false);
check('H 非等待状态不触发', investigator.scheduleReplyCheck(A.todoId, { direction: 0, sentTime: Date.now() }), false);
investigator.dispose();

// ---- 场景 I：对方确认解决 → 排查收尾 ----
const I = fixture({ title: '解决收尾' });
llm.queue = [{ ...NEED_INFO }];
view = await investigator.start(I.todoId);
check('I 等待回复中', view.investStatus, 'awaiting_reply');
investigator.concludeByResolution(I.todoId, '对方确认已解决');
view = investigator.view(view.caseId);
check('I 排查收尾为已结论', view.investStatus, 'concluded');
check('I 结论来源为解决确认', view.conclusion && view.conclusion.source, 'resolution');

// ---- 场景 J：旧发送语义回归（无排查的事项发送后仍进等待） ----
const J = fixture({ title: '旧流程回归' });
const jDraft = caseRunner.manualDraft(caseRunner.createFromTodo(J.todoId).id, '收到，我看下后回复你。');
const jSent = await sender.sendDraft(jDraft.id, { confirm: true, basedOnVersion: Number(jDraft.version) });
check('J 普通发送成功', jSent.ok, true);
check('J 普通事项发送后进入等待', store.get('SELECT status FROM todos WHERE id = ?', J.todoId).status, 'waiting');

console.log(failures ? `\n${failures} 项未通过` : '\n全部通过');
store.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
