/**
 * 事项引擎自检夹具（重设计 13.1 / 13.2 的自动化部分）。
 *
 * 用临时库 + 受控 mock 模型跑一遍关键路径：
 *   同群补充合并、同群独立请求并存、免打扰矩阵、关键词误判、重复分析、
 *   历史过期、回复后进入等待、完成后可恢复。
 *
 * 运行：node scripts/selftest-items.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store/db.js';
import { ItemEngine } from '../src/engine/item-engine.js';
import { TodoEngine } from '../src/engine/todo.js';
import { matchSuppression } from '../src/engine/rules.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-items-'));
const store = await openStore(join(dir, 'test.db'));
const myUserId = 'u_me';
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', ?)", myUserId);
store.run("INSERT INTO settings (key, value) VALUES ('selfName', ?)", '张工');

const config = {
  projects: [{ id: 'huaian', name: '淮安', aliases: ['淮安'], keywords: ['E3208000'] }],
  historyWeakHours: 24,
  historyDirectHours: 72,
  idleExpireDays: 7,
  privateUnreadDelayMin: 15,
  privateReplyDelayMin: 30,
  llmBatchSize: 8
};

/** 受控模型：按文本标记决定决策，方便断言。 */
const llm = {
  calls: 0,
  async completeJson({ prompt }) {
    this.calls += 1;
    const start = prompt.indexOf('[');
    const payload = JSON.parse(prompt.slice(start));
    return payload.map((item, index) => {
      const text = String(item.message.text || '');
      const first = item.candidates && item.candidates[0];
      if (text.includes('[merge]') && first) {
        return { index, decision: 'merge', todoId: first.id, confidence: 0.9 };
      }
      if (text.includes('[resolved]') && first) {
        return { index, decision: 'resolved', todoId: first.id, confidence: 0.9 };
      }
      if (text.includes('[noaction]')) {
        return { index, decision: 'no_action', confidence: 0.9 };
      }
      return {
        index,
        decision: 'new',
        title: text.replace(/\[[a-z]+\]/gi, '').trim().slice(0, 20),
        summary: text.slice(0, 80),
        category: 'bug',
        priority: 'normal',
        confidence: 0.85,
        requestIndex: 0
      };
    });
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

function addConversation({ id, type, title, notificationStatus = 0, unread = 0 }) {
  const [t, targetId] = id.split('_');
  store.run(
    `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status,
       last_msg_time, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    id, Number(t), targetId, title, unread, notificationStatus, Date.now(), Date.now()
  );
}

/** 一轮完整的队列消费：登记 + 分析（相当于一次 todo.scan）。 */
async function drain() {
  const queued = items.enqueue({ limit: 400 });
  const analyzed = await items.analyze({ limit: 40 });
  return Object.assign({ queued: queued.queued, late: queued.late }, analyzed);
}

let seq = 0;
function addMessage({ conversationId, text, sentTime, direction = 0, senderName = '李工', mentionedIds = '', mentionedAll = 0 }) {
  const uid = `msg-${++seq}`;
  store.run(
    `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction,
       message_type, content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all, refer_user_id, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, 'TextMessage', '{}', ?, ?, 1, '{}', ?, ?, '', ?)`,
    uid, seq, conversationId, `u_${seq}`, senderName, direction, text, sentTime, mentionedIds, mentionedAll, Date.now()
  );
  return uid;
}

const now = Date.now();
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// ---- 1. 普通群 @我：直接找我，建卡 ----
addConversation({ id: '3_g1', title: '淮安项目组' });
addMessage({
  conversationId: '3_g1',
  text: '@张工 上传附件报 500，看一下',
  sentTime: now - 1 * HOUR,
  mentionedIds: myUserId
});

let result = await drain();
check('普通群@我创建 1 张卡', result.created, 1);
let card = todos.list({ status: 'open' })[0];
check('责任级别为直接找我', card && card.responsibility, 'direct');
check('卡片带来源消息数', card && card.messageCount, 1);

// ---- 2. 同一问题的补充消息：并入原卡 ----
addMessage({ conversationId: '3_g1', text: '[merge] 补充截图和页面地址', sentTime: now - 50 * 60000 });
addMessage({ conversationId: '3_g1', text: '[merge] 还是同一个页面，点保存就报错', sentTime: now - 40 * 60000 });
addMessage({ conversationId: '3_g1', text: '[merge] 报错原文：NullPointerException', sentTime: now - 30 * 60000 });
result = await drain();
check('补充消息不新建卡', result.created, 0);
check('补充消息合并 3 条', result.merged, 3);
let open = todos.list({ status: 'open' });
check('同群仍然只有 1 张活跃卡', open.length, 1);
check('时间线累计 4 条有序记录', open[0].messageCount, 4);
const detail = todos.open(open[0].id);
check('详情消息按 sent_time 升序', detail.messages.map((m) => m.sentTime).sort((a, b) => a - b).join(','), detail.messages.map((m) => m.sentTime).join(','));

// ---- 3. 同群独立请求：允许并存 ----
addMessage({ conversationId: '3_g1', text: '[new] 临沂标段登录一直转圈，麻烦看下', sentTime: now - 20 * 60000 });
result = await drain();
check('独立请求新建第 2 张卡', result.created, 1);
check('同群两张活跃卡并存', todos.list({ status: 'open' }).length, 2);

// ---- 4. 免打扰群 @我：仍然建卡，只降提醒 ----
addConversation({ id: '3_g2', title: '运维值班群', notificationStatus: 1 });
addMessage({ conversationId: '3_g2', text: '@张工 麻烦确认下这个配置', sentTime: now - 10 * 60000, mentionedIds: myUserId });
result = await drain();
check('免打扰群@我仍然建卡', result.created, 1);
const quietCard = todos.list({ status: 'open' }).find((item) => item.conversationId === '3_g2');
check('卡片标记免打扰', quietCard && quietCard.quiet, true);

// ---- 5. 免打扰群普通求助：只进关注摘要 ----
addMessage({ conversationId: '3_g2', text: '这个接口好像有点慢，有人知道怎么回事吗？', sentTime: now - 5 * 60000 });
result = await drain();
check('免打扰群普通求助不建卡', result.created, 0);
check('进入关注摘要', result.attention, 1);
const attention = todos.attention({});
check('关注摘要按会话聚合', attention.length, 1);

// ---- 6. 普通群里只有关键词、没有请求上下文：不建卡 ----
addConversation({ id: '3_g3', title: '技术交流群' });
addMessage({ conversationId: '3_g3', text: '今天讨论接口和 500 报错的处理规范', sentTime: now - 8 * 60000 });
result = await drain();
check('无请求上下文的关键词不建卡', result.created, 0);

// ---- 7. 重复分析：同一消息不重复建卡 ----
const before = todos.list({ status: 'all' }).length;
const again = items.enqueue({ limit: 200 });
check('已分析消息不重新入队', again.queued, 0);
result = await drain();
check('重复分析不新增卡', todos.list({ status: 'all' }).length, before);

// ---- 8. 迟到 8 天的消息：只记过期 ----
addMessage({ conversationId: '3_g3', text: '@张工 请问这个单子怎么走流程', sentTime: now - 8 * DAY, mentionedIds: myUserId });
result = await drain();
check('超历史窗口不建卡', result.created, 0);
check('记为过期', result.late, 1);

// ---- 9. 我在面板发送后：事项进入等待，对方回复后唤醒 ----
const target = todos.list({ status: 'open', sort: 'recent' })[0];
todos.updateStatus(target.id, 'waiting', { by: 'test' });
check('手动进入等待', todos.get(target.id).status, 'waiting');
addMessage({ conversationId: target.conversationId, text: '[merge] 我又试了下，还是有同样的问题', sentTime: now - 1 * 60000 });
result = await drain();
check('对方回复唤醒同一事项', todos.get(target.id).status, 'open');
check('没有为回复新建卡', result.created, 0);

// ---- 10. 过期与恢复 ----
store.run("UPDATE todos SET last_activity_at = ? WHERE id = ?", now - 9 * DAY, target.id);
const expired = items.expire({ now });
check('长期无活动自动过期', expired.expired >= 1, true);
check('过期后状态为 expired', todos.get(target.id).status, 'expired');
todos.restore(target.id);
check('恢复回到待处理', todos.get(target.id).status, 'open');
check('恢复不写抑制规则', todos.listSuppressions().length, 0);

// ---- 11. 完成与稍后 ----
todos.complete(target.id);
check('完成后状态为 done', todos.get(target.id).status, 'done');
todos.restore(target.id);
todos.snooze(target.id, { minutes: 30 });
check('稍后状态为 snoozed', todos.get(target.id).status, 'snoozed');
store.run("UPDATE todos SET snoozed_until = ? WHERE id = ?", Date.now() - 1000, target.id);
todos.list({ status: 'open' });
check('到点后自动回到待处理', todos.get(target.id).status, 'open');

// ---- 12. 候选事项数量与队列顺序 ----
const queue = todos.list({ status: 'open' });
check('队列按责任与等待时长排序', queue[0].responsibility, 'direct');
check('计数接口可用', typeof todos.counts().open, 'number');


// ---- 13. 私聊/群组分类与单事项快捷忽略 ----
addConversation({ id: '1_private', title: '黄钦' });
addMessage({ conversationId: '1_private', text: '麻烦帮我看下这个样式问题', sentTime: now - 2 * HOUR });
addConversation({ id: '3_quick', title: '临沂档案沟通群' });
addMessage({ conversationId: '3_quick', text: '@张工 上传电子件的 SQL 麻烦看下', sentTime: now - 2 * HOUR, mentionedIds: myUserId });
result = await drain();
const privateCard = todos.list({ status: 'all' }).find((item) => item.conversationId === '1_private');
const quickCard = todos.list({ status: 'all' }).find((item) => item.conversationId === '3_quick');
check('私聊夹具已生成事项', Boolean(privateCard), true);
check('群组快捷忽略夹具已生成事项', Boolean(quickCard), true);

const dismissed = todos.dismiss(quickCard.id, { scope: 'todo', days: 0, reason: '列表快捷忽略' });
check('快捷忽略只更新当前事项状态', dismissed.todo.status, 'dismissed');
check('快捷忽略记录单事项范围', dismissed.suppression.scope, 'todo');
check('忽略规则显示事项与来源名', todos.listSuppressions().find((item) => item.id === dismissed.suppression.id).targetLabel.includes('临沂档案沟通群'), true);
const quickRule = store.get('SELECT * FROM todo_suppressions WHERE id = ?', dismissed.suppression.id);
check('单事项规则按 todoId 匹配', Boolean(matchSuppression([quickRule], { conversationId: quickCard.conversationId, todoId: quickCard.id })), true);
check('单事项规则不按 conversationId 误匹配', matchSuppression([quickRule], { conversationId: quickCard.id, todoId: 'another-todo' }), null);

addMessage({ conversationId: '3_quick', text: '[new] 另一个独立问题，请帮忙确认', sentTime: now - 30 * 60000, mentionedIds: myUserId });
result = await drain();
check('忽略当前事项不屏蔽同群新事项', result.created, 1);

todos.restore(quickCard.id);
check('撤销后当前事项恢复待处理', todos.get(quickCard.id).status, 'open');
check('撤销后清理单事项忽略规则', todos.listSuppressions().some((item) => item.id === dismissed.suppression.id), false);
const dismissedAgain = todos.dismiss(quickCard.id, { scope: 'todo', days: 0, reason: '测试规则页恢复' });
todos.deleteSuppression(dismissedAgain.suppression.id);
check('从忽略规则撤销会恢复对应事项', todos.get(quickCard.id).status, 'open');

const privateOnly = todos.list({ status: 'all', conversationType: 1 });
const groupOnly = todos.list({ status: 'all', conversationType: 3 });
check('私聊分类有数据且类型全部正确', privateOnly.length > 0 && privateOnly.every((item) => Number(item.conversationType) === 1), true);
check('群组分类有数据且类型全部正确', groupOnly.length > 0 && groupOnly.every((item) => Number(item.conversationType) === 3), true);

// ---- 14. 建卡时保留同会话历史上下文（页面地址不能丢） ----
addConversation({ id: '3_ctx', title: '淮安客服交流群' });
const historyUid = addMessage({
  conversationId: '3_ctx',
  text: '申请发票页面不显示信用代码，页面地址 https://ggzy.example/fapiao/SanFangKaiPiao',
  sentTime: now - 12 * 60000,
  senderName: '陆洁'
});
addMessage({
  conversationId: '3_ctx',
  text: '[图片](https://im.example/screenshot1.png)',
  sentTime: now - 11 * 60000,
  senderName: '陆洁'
});
addMessage({
  conversationId: '3_ctx',
  text: '[图片](https://im.example/screenshot2.png)',
  sentTime: now - 10.5 * 60000,
  senderName: '陆洁'
});
addMessage({
  conversationId: '3_ctx',
  text: '@张工 刘远洋请看下这个申请发票问题',
  sentTime: now - 10 * 60000,
  senderName: '刘远洋',
  mentionedIds: myUserId
});
result = await drain();
const contextCard = todos.list({ status: 'all' }).find((item) => item.conversationId === '3_ctx');
check('历史上下文夹具已建卡', Boolean(contextCard), true);
const contextDetail = todos.open(contextCard.id);
check('建卡时挂入历史上下文消息', contextDetail.messages.some((message) => message.uid === historyUid), true);
check('关键消息保留页面地址', contextDetail.keyMessages.some((message) => message.text.includes('https://ggzy.example/fapiao')), true);
check('历史上下文不计入来源消息数', todos.get(contextCard.id).messageCount, 1);
store.run("DELETE FROM todo_messages WHERE todo_id = ? AND relation = 'context'", contextCard.id);
check('模拟旧卡缺少历史上下文', todos.open(contextCard.id).messages.length, 1);
const backfilled = items.backfillContext();
check('旧卡补齐历史上下文', todos.open(contextCard.id).messages.some((message) => message.text.includes('https://ggzy.example/fapiao')), true);
check('上下文补齐有实际写入', backfilled.linked > 0, true);
check('上下文补齐可重复执行', items.backfillContext().linked, 0);

console.log(`\n共 ${failures} 项失败`);
store.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
