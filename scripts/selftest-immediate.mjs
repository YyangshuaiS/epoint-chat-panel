/**
 * 手动「分析新消息」语义自检（immediate）。
 *
 * 覆盖：手动扫描只放开「私聊静默等待」这一道闸门，不绕过历史时效、不提前失败退避、
 *       不重算已定性的消息。
 *
 * 运行：node scripts/selftest-immediate.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import { ItemEngine } from '../src/engine/item-engine.js';
import { TodoEngine } from '../src/engine/todo.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-immediate-'));
const store = await openStore(join(dir, 'test.db'));
const myUserId = 'u_me';
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', ?)", myUserId);
store.run("INSERT INTO settings (key, value) VALUES ('selfName', ?)", '张工');

const config = {
  projects: [],
  historyWeakHours: 24,
  historyDirectHours: 72,
  idleExpireDays: 7,
  privateUnreadDelayMin: 15,
  privateReplyDelayMin: 30,
  llmBatchSize: 8
};

const llm = {
  calls: 0,
  async completeJson({ prompt }) {
    this.calls += 1;
    const payload = JSON.parse(prompt.slice(prompt.indexOf('[')));
    return payload.map((item, index) => ({
      index,
      decision: 'new',
      title: '测试事项' + index,
      summary: String(item.message.text || '').slice(0, 80),
      category: 'bug',
      priority: 'normal',
      confidence: 0.9,
      requestIndex: 0
    }));
  }
};

const logger = { info() {}, warn: (...args) => console.log('[warn]', ...args), error: (...args) => console.log('[error]', ...args) };
const syncer = { myUserId: () => myUserId };
const items = new ItemEngine({ store, config, llm, logger, syncer });
const todos = new TodoEngine({ store, config, llm, logger, syncer, items });

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实际 ${JSON.stringify(actual)}`}`);
}

let seq = 0;
function addConversation(id, unread = 1) {
  const [type, targetId] = id.split('_');
  store.run(
    `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status,
       last_msg_time, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    id, Number(type), targetId, '姜思月', unread, Date.now(), Date.now()
  );
}
function addMessage(conversationId, text, sentTime, direction = 0) {
  const uid = 'm-' + (++seq);
  store.run(
    `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction,
       message_type, content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all,
       refer_user_id, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, 'TextMessage', '{}', ?, ?, 1, '{}', '', 0, '', ?)`,
    uid, seq, conversationId, 'u_' + seq, '姜思月', direction, text, sentTime, Date.now()
  );
  return uid;
}

const now = Date.now();
const HOUR = 3600 * 1000;
const TEXT = '麻烦帮看下临沂项目建设工程项目注册招标人统一社会信用代码没有必填，处理下？';

// 用例 1：刚到的私聊 direct，静默期内普通扫描不处理
addConversation('1_c1', 1);
const uid1 = addMessage('1_c1', TEXT, now);
let result = await todos.scan({});
let row = store.get('SELECT decision, responsibility, next_retry_at FROM message_analysis WHERE message_uid = ?', uid1);
check('静默期内普通扫描不建卡', result.created || 0, 0);
check('规则判为直接找我', row.responsibility, 'direct');
check('仍在待分析队列', row.decision, 'pending');
check('静默到期时间 = 发送时间 + 15 分钟', Math.round((row.next_retry_at - now) / 60000), 15);

// 用例 2：同一轮手动 immediate 扫描立即处理
const before = llm.calls;
result = await todos.scan({ immediate: true });
row = store.get('SELECT decision FROM message_analysis WHERE message_uid = ?', uid1);
const cards = store.all('SELECT status FROM todos WHERE conversation_id = ?', '1_c1');
check('手动扫描立即建卡', result.created || 0, 1);
check('分析终态为已建卡', row.decision, 'created');
check('卡片处于待处理', cards.length === 1 && cards[0].status, 'open');
check('模型只调用一次', llm.calls - before, 1);

// 用例 3：immediate 不绕过历史时效（100 小时前）
addConversation('1_c2', 1);
const uid2 = addMessage('1_c2', TEXT, now - 100 * HOUR);
result = await todos.scan({ immediate: true });
row = store.get('SELECT decision FROM message_analysis WHERE message_uid = ?', uid2);
check('历史窗口外的消息仍记过期', row.decision, 'expired');
check('过期消息不建卡', result.created || 0, 0);

// 用例 4：immediate 不提前失败退避
addConversation('1_c3', 1);
const uid3 = addMessage('1_c3', TEXT, now);
store.run(
  `INSERT OR REPLACE INTO message_analysis
     (message_uid, conversation_id, decision, next_retry_at, attempts, responsibility, analyzed_at, error, created_at)
   VALUES (?, ?, 'waiting_retry', ?, 2, 'direct', ?, '模型超时', ?)`,
  uid3, '1_c3', now + HOUR, now, now
);
result = await todos.scan({ immediate: true });
row = store.get('SELECT decision, next_retry_at FROM message_analysis WHERE message_uid = ?', uid3);
check('等待重试仍保持等待', row.decision, 'waiting_retry');
check('等待重试不被立即拉取', row.next_retry_at > now, true);

// 用例 5：已定性的消息不会被重算
addConversation('1_c4', 1);
const uid4 = addMessage('1_c4', '哈哈哈好的', now);
store.run(
  `INSERT OR REPLACE INTO message_analysis (message_uid, conversation_id, decision, responsibility, analyzed_at, error, created_at)
   VALUES (?, ?, 'attention', 'discussion', ?, '仅讨论，保留消息即可', ?)`,
  uid4, '1_c4', now, now
);
const callsBefore = llm.calls;
result = await todos.scan({ immediate: true });
row = store.get('SELECT decision FROM message_analysis WHERE message_uid = ?', uid4);
check('已定性消息保持原终态', row.decision, 'attention');
check('不重复调用模型', llm.calls - callsBefore, 0);

store.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n共 ${failures} 项失败`);
process.exit(failures ? 1 : 0);
