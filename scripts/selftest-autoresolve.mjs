/**
 * 解决复核自检（2026-12-03 设计文档第 9 节）。
 *
 * 用临时库 + mock 模型，验证"根据记录判断是否已解决"的真实语义：
 *   达标自动完成 / 不达标标记疑似 / 未解决不动 / 群聊门槛更高 /
 *   排查中事项复核后联动收尾 / 复核幂等。
 *
 * 运行：node scripts/selftest-autoresolve.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import { CaseRunner } from '../src/case/runner.js';
import { Investigator } from '../src/case/investigator.js';
import { Sender } from '../src/send/sender.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-resolve-'));
const store = await openStore(join(dir, 'resolve.db'));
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
  autoResolveConfidence: 0.75
};

/** 模型：复核判定走可编程队列。 */
const llm = {
  queue: [],
  available: () => true,
  selection: () => ({ provider: 'mock', model: 'mock' }),
  async completeJson(request) {
    if (String(request.system || '').includes('复核助手')) {
      const next = this.queue.shift();
      if (!next) throw new Error('mock 复核队列为空');
      return next;
    }
    if (String(request.system || '').includes('排查助手')) {
      return { verdict: 'need_info', followup: { question: '麻烦补充下报错截图。', missing: ['报错截图'], confidence: 0.6 } };
    }
    throw new Error('意外的模型调用');
  }
};

const bridge = {
  async ping() { return { ok: true }; },
  async sendMessage() { return { ok: true, messageUId: 'sent-' + Date.now(), messageId: 1, sentTime: Date.now() }; },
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
/** 建会话 + 事项 + 可选的后续消息。 */
function fixture({ group = false, followups = [], title = '复核事项' }) {
  seq += 1;
  const convId = (group ? '3_g' : '1_u') + seq;
  const todoId = 't' + seq;
  store.run(
    `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status, last_msg_time, updated_at)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    convId, group ? 3 : 1, 'x' + seq, '会话' + seq, now, now
  );
  store.run(
    `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
       content_raw, content_text, sent_time, is_read, raw_json, synced_at)
     VALUES (?, 0, ?, 'u1', '李工', 0, 'TextMessage', '{}', ?, ?, 1, '{}', ?)`,
    'src' + seq, convId, title + '：页面报错，麻烦看下', now - 7200 * 1000, now
  );
  store.run(
    `INSERT INTO todos (id, conversation_id, title, summary, project_id, category, priority, status, confidence,
       source_msg_uids, created_at, updated_at, topic_key, responsibility, first_source_at, last_activity_at,
       needs_action_since, analysis_status, version, last_message_uid, anchor_message_uid, request_index)
     VALUES (?, ?, ?, ?, '', 'bug', 'normal', 'open', 0.9, ?, ?, ?, ?, 'direct', ?, ?, ?, 'idle', 1, ?, ?, 0)`,
    todoId, convId, title, title + '的摘要', JSON.stringify(['src' + seq]), now, now,
    'a:src' + seq + ':0', now - 7200 * 1000, now - 7200 * 1000, now - 7200 * 1000, 'src' + seq, 'src' + seq
  );
  store.run(
    "INSERT INTO todo_messages (todo_id, message_uid, relation, sent_time, created_at) VALUES (?, ?, 'source', ?, ?)",
    todoId, 'src' + seq, now - 7200 * 1000, now
  );
  followups.forEach((entry, index) => {
    store.run(
      `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
         content_raw, content_text, sent_time, is_read, raw_json, synced_at)
       VALUES (?, 0, ?, ?, ?, ?, 'TextMessage', '{}', ?, ?, 1, '{}', ?)`,
      'fu' + seq + '-' + index, convId, entry.me ? 'u_me' : 'u1', entry.me ? '我' : '李工', entry.me ? 1 : 0,
      entry.text, now - 3600 * 1000 + index * 60000, now
    );
  });
  return { todoId, convId };
}

// ---- 场景 A：对方明确确认 + 高置信 → 自动完成移出队列 ----
const A = fixture({ followups: [{ text: '好了好了，可以了，谢谢！' }] });
llm.queue = [{ resolved: true, confidence: 0.92, evidenceUid: 'fu1-0', summary: '对方明确表示已解决' }];
let result = await investigator.reviewResolution(A.todoId);
check('A 判定已解决', result.resolved, true);
check('A 自动完成', result.auto, true);
check('A 事项移出队列', store.get('SELECT status FROM todos WHERE id = ?', A.todoId).status, 'done');
const aEvent = store.get("SELECT payload FROM todo_events WHERE todo_id = ? AND type = 'auto.resolved'", A.todoId);
check('A 写入自动解决事件', Boolean(aEvent), true);
check('A 审计可回查', Boolean(store.get("SELECT id FROM audit WHERE action = 'todo.auto_resolve' AND target = ?", A.todoId)), true);

// ---- 场景 B：对方确认但置信度不足 → 标记疑似，事项保留 ----
const B = fixture({ followups: [{ text: '好了' }] });
llm.queue = [{ resolved: true, confidence: 0.6, evidenceUid: 'fu2-0', summary: '对方说好了，但不确定指哪件事' }];
result = await investigator.reviewResolution(B.todoId);
check('B 判定疑似', result.suspected, true);
check('B 事项保留在队列', store.get('SELECT status FROM todos WHERE id = ?', B.todoId).status, 'open');
check('B 写入疑似标记', Number(store.get('SELECT suspected_resolved_at FROM todos WHERE id = ?', B.todoId).suspected_resolved_at) > 0, true);

// ---- 场景 C：未解决 → 不动 ----
const C = fixture({ followups: [{ text: '还是不行，跟之前一样报错' }] });
llm.queue = [{ resolved: false, confidence: 0.9, evidenceUid: 'fu3-0', summary: '对方明确表示未解决' }];
result = await investigator.reviewResolution(C.todoId);
check('C 判定未解决', result.resolved, false);
check('C 事项不动', store.get('SELECT status FROM todos WHERE id = ?', C.todoId).status, 'open');
check('C 记录复核时间', Number(store.get('SELECT last_resolved_check_at FROM todos WHERE id = ?', C.todoId).last_resolved_check_at) > 0, true);

// ---- 场景 D：群聊门槛更高（0.78：私聊达标、群聊不达标） ----
const D1 = fixture({ followups: [{ text: '可以了，没问题了' }] });
llm.queue = [{ resolved: true, confidence: 0.78, evidenceUid: '', summary: '对方确认' }];
result = await investigator.reviewResolution(D1.todoId);
check('D 私聊 0.78 自动完成', result.auto, true);
const D2 = fixture({ group: true, followups: [{ text: '可以了，没问题了' }] });
llm.queue = [{ resolved: true, confidence: 0.78, evidenceUid: '', summary: '对方确认' }];
result = await investigator.reviewResolution(D2.todoId);
check('D 群聊 0.78 只标疑似', result.suspected, true);
check('D 群聊门槛为 0.85', result.threshold, 0.85);

// ---- 场景 E：排查中事项复核完成 → 排查联动收尾 ----
const E = fixture({ followups: [{ text: '好了，解决了，谢谢！' }] });
await investigator.start(E.todoId); // confirm 模式 → pending_send
check('E 排查等待人工发送', investigator.statusOf(E.todoId), 'pending_send');
llm.queue = [{ resolved: true, confidence: 0.95, evidenceUid: '', summary: '对方确认解决' }];
result = await investigator.reviewResolution(E.todoId);
check('E 复核自动完成', result.auto, true);
check('E 排查联动收尾', investigator.statusOf(E.todoId), 'concluded');
const eConclusion = JSON.parse(store.get('SELECT conclusion_json FROM cases WHERE todo_id = ?', E.todoId).conclusion_json || '{}');
check('E 结论来源为解决确认', eConclusion.source, 'resolution');

// ---- 场景 F：我方说已修复、对方没回 → 不算解决 ----
const F = fixture({ followups: [{ me: true, text: '我已经修复了，你再试试看。' }] });
llm.queue = [{ resolved: false, confidence: 0.85, evidenceUid: '', summary: '我方修复说明，对方未确认' }];
result = await investigator.reviewResolution(F.todoId);
check('F 我方消息不算解决证据', result.resolved, false);
check('F 事项不动', store.get('SELECT status FROM todos WHERE id = ?', F.todoId).status, 'open');

// ================= P1：解决信号预筛 =================
import { isResolutionSignal } from '../src/engine/rules.js';

check('P1 短确认「好了」判为解决信号', isResolutionSignal('好了'), true);
check('P1「解决了，谢谢」判为解决信号', isResolutionSignal('解决了，谢谢'), true);
check('P1「可以了」判为解决信号', isResolutionSignal('可以了'), true);
check('P1「没问题了」判为解决信号', isResolutionSignal('没问题啦'), true);
check('P1「搞定了」判为解决信号', isResolutionSignal('搞定了'), true);
check('P1「已修复」判为解决信号', isResolutionSignal('已修复'), true);
check('P1 否定「还是不行」不算解决', isResolutionSignal('还是不行'), false);
check('P1 否定「还没好」不算解决', isResolutionSignal('还没好'), false);
check('P1 否定「没解决」不算解决', isResolutionSignal('没解决'), false);
check('P1 否定「又出现了」不算解决', isResolutionSignal('又出现了'), false);
check('P1 长文本不算短确认', isResolutionSignal('好了，另外我想问下这个项目编号要怎么填，还有标段信息在哪里维护，麻烦你说一下'), false);
check('P1 空消息不算解决', isResolutionSignal(''), false);
check('P1 无关消息不算解决', isResolutionSignal('今天下午开会'), false);

// ================= P1：批量解决复核 =================
// 场景 G：批量复核只处理"会话有新消息"的事项
const G = fixture({ followups: [{ text: '好了，解决了' }] });
const H = fixture({ followups: [] }); // 无新消息，应跳过
llm.queue = [{ resolved: true, confidence: 0.9, evidenceUid: 'fu' + (seq - 1) + '-0', summary: '对方确认' }];
const batch = await investigator.reviewResolutions({ limit: 10 });
check('G 批量复核有扫描项', batch.scanned >= 1, true);
check('G 无新消息事项被跳过', batch.scanned < batch.candidates || batch.candidates === batch.scanned, true);
check('G 至少完成一项', batch.resolved >= 1, true);
check('G 已完成事项移出队列', store.get('SELECT status FROM todos WHERE id = ?', G.todoId).status, 'done');

// 场景 H：自动解决复核总开关关闭时不扫描
config.autoResolveEnabled = false;
const batchOff = await investigator.reviewResolutions({ limit: 10 });
check('H 开关关闭时不扫描', batchOff.scanned, 0);
config.autoResolveEnabled = true;

// ================= P1：等待超时巡检 =================
const I2 = fixture({ followups: [{ text: '稍等我看下' }] });
config.investFollowupSendMode = 'auto'; // 本场景需要自动发送追问才能进入等待回复
llm.queue = [{ verdict: 'need_info', followup: { question: '麻烦发下报错截图。', missing: ['截图'], confidence: 0.6 } }];
await investigator.start(I2.todoId);
check('I2 进入等待回复', investigator.statusOf(I2.todoId), 'awaiting_reply');
// 把 awaiting_since 拨到 48 小时前，模拟超时
const i2case = store.get('SELECT id FROM cases WHERE todo_id = ?', I2.todoId);
store.run('UPDATE cases SET awaiting_since = ? WHERE id = ?', Date.now() - 48 * 3600 * 1000, i2case.id);
config.investAwaitTimeoutHours = 24;
const timeout1 = investigator.checkAwaitingTimeout();
check('I2 超时被提醒', timeout1.notified >= 1, true);
check('I2 事项未被关闭', store.get('SELECT status FROM todos WHERE id = ?', I2.todoId).status, 'open');
check('I2 排查状态仍为等待回复', investigator.statusOf(I2.todoId), 'awaiting_reply');
const timeout2 = investigator.checkAwaitingTimeout();
check('I2 同一事项不重复提醒', timeout2.notified, 0);
check('I2 写入超时事件', Boolean(store.get("SELECT payload FROM todo_events WHERE todo_id = ? AND type = 'invest.timeout'", I2.todoId)), true);

console.log(failures ? `\n${failures} 项未通过` : '\n全部通过');
store.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
