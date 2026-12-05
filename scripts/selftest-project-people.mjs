/**
 * 人员 → 项目归属自检（2026-12-03）。
 *
 * 覆盖：项目 members 配置归一化、姓名/userId 命中、私聊与群聊（发送者/群内成员）判定、
 * 文本兜底、开关、事项建卡的项目来源锁定、办理工作台定位、v4 迁移与代码检索能力。
 *
 * 运行：node scripts/selftest-project-people.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore, SCHEMA_VERSION } from '../src/store/db.js';
import { resolveConfig, applyConfigPatch, CONFIG_FIELDS } from '../src/config.js';
import {
  memberListOf,
  buildMemberIndex,
  conversationMemberKeys,
  resolveProjectByPeople,
  resolveProjectForMessage
} from '../src/engine/project-people.js';
import { ItemEngine } from '../src/engine/item-engine.js';
import { TodoEngine } from '../src/engine/todo.js';
import { CaseRunner } from '../src/case/runner.js';
import { searchCode } from '../src/case/code-search.js';
import { createApi } from '../src/api/routes.js';

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实际 ${JSON.stringify(actual)}`}`);
}

// ---------------------------------------------------------------- 1. 配置
const baseConfig = resolveConfig({});
check('默认开启按人员归属', baseConfig.projectByMember, true);
check('设置页有「按人员归属项目」开关', CONFIG_FIELDS.some((field) => field.key === 'projectByMember'), true);
check('默认项目 members 为空数组', baseConfig.projects[0].members, []);

const projectsForConfig = [
  { id: 'huaian', name: '淮安', members: ['张三', { userId: 'u_lisi', name: '李四' }] },
  { id: 'linyi', name: '临沂', members: ['王五'] }
];
const patched = applyConfigPatch(baseConfig, { projects: projectsForConfig });
check('members 写入无错误', patched.errors, []);
check('字符串成员原样保留', baseConfig.projects[0].members[0], '张三');
check('对象成员归一化', baseConfig.projects[0].members[1], { userId: 'u_lisi', name: '李四', aliases: [] });
const badMembers = applyConfigPatch(resolveConfig({}), { projects: [{ id: 'x', members: 'not-array' }] });
check('members 非数组报错', badMembers.errors.length, 1);

// ---------------------------------------------------------------- 2. 索引
const projects = [
  {
    id: 'huaian',
    name: '淮安',
    aliases: ['淮安'],
    keywords: ['E3208000'],
    members: ['张三', { userId: 'u_lisi', name: '李四', aliases: ['李工'] }]
  },
  { id: 'linyi', name: '临沂', aliases: ['临沂'], keywords: ['SDGP37'], members: ['王五'] }
];
const list = memberListOf(projects[0]);
check('成员数量', list.length, 2);
check('字符串成员键', list[0].keys, ['张三']);
check('对象成员键含别名', list[1].keys.slice().sort(), ['u_lisi', '李工', '李四'].sort());
const index = buildMemberIndex(projects);
check('姓名可命中项目', index.byKey.get('张三').project.id, 'huaian');
check('userId 可命中项目', index.byKey.get('u_lisi').project.id, 'huaian');
check('别名命中项目', index.byKey.get('李工').project.id, 'huaian');
check('未配置的人不命中', index.byKey.get('赵六'), undefined);

const conflictIndex = buildMemberIndex([
  { id: 'huaian', name: '淮安', members: ['张三'] },
  { id: 'linyi', name: '临沂', members: ['张三'] }
]);
check('重复配置先配先得', conflictIndex.byKey.get('张三').project.id, 'huaian');
check('记录人员冲突', conflictIndex.conflicts.length, 1);

// ---------------------------------------------------------------- 3. 会话判定
const dir = mkdtempSync(join(tmpdir(), 'epcp-people-'));
const store = await openStore(join(dir, 'test.db'));
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', ?)", 'u_me');
store.run("INSERT INTO settings (key, value) VALUES ('selfName', ?)", '张工');

function addConversation({ id, type, title, notificationStatus = 0, unread = 0 }) {
  const targetId = id.split('_').slice(1).join('_');
  store.run(
    `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status,
       last_msg_time, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    id, Number(type), targetId, title, unread, notificationStatus, Date.now(), Date.now()
  );
}
let seq = 0;
function addMessage({ conversationId, senderId = '', senderName = '', direction = 0, text, sentTime, mentionedIds = '', mentionedAll = 0 }) {
  const uid = `msg-${++seq}`;
  store.run(
    `INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction,
       message_type, content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all, refer_user_id, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, 'TextMessage', '{}', ?, ?, 1, '{}', ?, ?, '', ?)`,
    uid, seq, conversationId, senderId || `u_${seq}`, senderName, Number(direction), text, sentTime, mentionedIds, mentionedAll, Date.now()
  );
  return uid;
}
const conversationOf = (id) => store.get('SELECT * FROM conversations WHERE id = ?', id);
const now = Date.now();
const MINUTE = 60 * 1000;

// 3.1 私聊：对方 userId
addConversation({ id: '1_u_lisi', type: 1, title: '李四', unread: 1 });
addMessage({ conversationId: '1_u_lisi', senderId: 'u_lisi', senderName: '李四', text: '登录报错，帮忙看下', sentTime: now - 20 * MINUTE });
let resolved = resolveProjectByPeople({ projects, conversation: conversationOf('1_u_lisi'), store });
check('私聊按对方 userId 归属', resolved && resolved.project.id, 'huaian');
check('私聊归属来源', resolved && resolved.detail, '私聊对方');
check('私聊命中人员名', resolved && resolved.memberLabel, '李四');

// 3.1b 私聊：库里 userId 大小写与配置不一致也要命中
addConversation({ id: '1_U_LISI', type: 1, title: '李四', unread: 1 });
resolved = resolveProjectByPeople({ projects, conversation: conversationOf('1_U_LISI'), store });
check('userId 匹配不区分大小写', resolved && resolved.project.id, 'huaian');

// 3.2 私聊：只有标题姓名
addConversation({ id: '1_u_zhangsan', type: 1, title: '张三', unread: 1 });
addMessage({ conversationId: '1_u_zhangsan', senderId: 'u_zhangsan', senderName: '张三', text: '页面打不开', sentTime: now - 20 * MINUTE });
resolved = resolveProjectByPeople({ projects, conversation: conversationOf('1_u_zhangsan'), store });
check('私聊按对方姓名归属', resolved && resolved.project.id, 'huaian');

// 3.3 群聊：当前消息发送者
addConversation({ id: '3_g1', type: 3, title: '项目管理群' });
resolved = resolveProjectByPeople({
  projects,
  conversation: conversationOf('3_g1'),
  message: { senderId: 'u_lisi', senderName: '李四' },
  store
});
check('群聊按消息发送者归属', resolved && resolved.project.id, 'huaian');
check('群聊发送者来源', resolved && resolved.detail, '群消息发送者');

// 3.4 群聊：发送者没配，但群里有人（王五）发过言
addConversation({ id: '3_g2', type: 3, title: '临沂协作群' });
addMessage({ conversationId: '3_g2', senderId: 'u_wangwu', senderName: '王五', text: '招标文件下载不了', sentTime: now - 30 * MINUTE });
resolved = resolveProjectByPeople({
  projects,
  conversation: conversationOf('3_g2'),
  message: { senderId: 'u_other', senderName: '赵六' },
  store
});
check('群聊按群内成员归属', resolved && resolved.project.id, 'linyi');
check('群内成员来源', resolved && resolved.detail, '群内成员');
const memberKeys = conversationMemberKeys(store, conversationOf('3_g2'));
check('群成员键包含发言人', memberKeys.includes('王五'), true);

// 3.5 没人命中：退回文本，再退回 null
addConversation({ id: '3_g3', type: 3, title: '技术交流群' });
resolved = resolveProjectForMessage({
  projects,
  conversation: conversationOf('3_g3'),
  message: { text: '淮安标段 E3208000 报错' },
  store
});
check('无人员命中退回文本', resolved && resolved.source, 'text');
check('文本命中项目', resolved && resolved.project.id, 'huaian');
resolved = resolveProjectForMessage({ projects, conversation: conversationOf('3_g3'), message: { text: '今天天气不错' }, store });
check('都没有命中返回 null', resolved, null);

// 3.6 开关关闭后不再按人员
resolved = resolveProjectForMessage({
  projects,
  conversation: conversationOf('1_u_lisi'),
  message: { text: '' },
  store,
  byMember: false
});
check('关闭按人员后不命中', resolved, null);

// ---------------------------------------------------------------- 4. 事项建卡：人员锁定
const config = resolveConfig({ projects });
config.historyWeakHours = 72;
config.historyDirectHours = 72;

const llm = {
  async completeJson({ prompt }) {
    const start = prompt.indexOf('[');
    const payload = JSON.parse(prompt.slice(start));
    return payload.map((item, index) => ({
      index,
      decision: 'new',
      title: '登录报错',
      summary: String(item.message.text || '').slice(0, 80),
      // 故意给一个错误的项目，验证"按人员归属"不会被模型覆盖
      project: 'wuxi',
      category: 'bug',
      priority: 'normal',
      topicKey: 'login-fail',
      requestIndex: 0,
      confidence: 0.9
    }));
  }
};
const logger = { info() {}, warn: () => {}, error: () => {} };
const syncer = { myUserId: () => 'u_me' };
const items = new ItemEngine({ store, config, llm, logger, syncer });
const todos = new TodoEngine({ store, config, llm, logger, syncer, items });

async function drain(options = {}) {
  const queued = items.enqueue({ limit: 400 });
  const analyzed = await items.analyze(Object.assign({ limit: 40 }, options));
  return Object.assign({ queued: queued.queued }, analyzed);
}

let result = await drain();
check('私聊事项建卡成功', result.created >= 1, true);
const privateCard = todos.list({ status: 'open' }).find((item) => item.conversationId === '1_u_lisi');
check('私聊事项归属到人员配置的项目', privateCard && privateCard.project, 'huaian');
check('私聊事项记录归属来源', privateCard && privateCard.projectSource, 'member');
check('私聊事项记录命中人员', privateCard && privateCard.projectMember, '李四');

// 群聊里王五发言（临沂）→ 事项归属临沂
addMessage({ conversationId: '3_g2', senderId: 'u_wangwu', senderName: '王五', text: '这个标段页面又打不开了，麻烦处理一下', sentTime: now - 10 * MINUTE });
result = await drain();
const groupCard = todos.list({ status: 'open' }).find((item) => item.conversationId === '3_g2');
check('群聊事项归属到群成员的项目', groupCard && groupCard.project, 'linyi');
check('群聊事项记录归属来源', groupCard && groupCard.projectSource, 'member');

// ---------------------------------------------------------------- 5. 办理工作台定位
const runner = new CaseRunner({ store, config, llm, logger, syncer });
const located = runner.resolveProjectFor({ conversation: conversationOf('1_u_lisi'), text: '登录报错' });
check('办理按人员定位项目', located.project && located.project.id, 'huaian');
check('办理定位来源为人员', located.source, 'member');
const textLocated = runner.resolveProjectFor({ conversation: conversationOf('3_g3'), text: '临沂 SDGP37 的问题' });
check('办理无人员时退回文本', textLocated.project && textLocated.project.id, 'linyi');
const caseItem = runner.createFromTodo(privateCard.id);
check('办理上下文记录项目来源', caseItem && caseItem.context.projectSource, 'member');
check('办理上下文记录项目', caseItem && caseItem.projectId, 'huaian');

// 5.1 存量事项按人员配置回填（幂等）
store.run(
  "UPDATE todos SET project_id = 'wuxi', project_source = 'model', project_member = '' WHERE id = ?",
  privateCard.id
);
let backfill = items.backfillProjectByPeople();
check('存量事项按人员纠正项目', backfill.updated >= 1, true);
const fixed = todos.get(privateCard.id);
check('纠正后的项目', fixed.project, 'huaian');
check('纠正后的来源', fixed.projectSource, 'member');
check('纠正后记录人员', fixed.projectMember, '李四');
backfill = items.backfillProjectByPeople();
check('回填幂等（第二次不再写库）', backfill.updated, 0);

// ---------------------------------------------------------------- 6. 迁移与代码检索
const columns = new Set(store.all('PRAGMA table_info(todos)').map((row) => String(row.name)));
check('todos 增加 project_source 列', columns.has('project_source'), true);
check('todos 增加 project_member 列', columns.has('project_member'), true);
check('数据库版本与迁移定义一致', SCHEMA_VERSION, 5);

const codeDir = join(dir, 'code');
mkdirSync(join(codeDir, 'src', 'main', 'java'), { recursive: true });
writeFileSync(join(codeDir, 'src', 'main', 'java', 'LoginService.java'), 'public class LoginService {\n  // NullPointerException 复现\n}\n', 'utf8');
const searched = searchCode([{ label: 'project', path: codeDir, writable: true }], { pattern: 'NullPointerException', limit: 10 });
check('项目代码可检索', searched.hits.length, 1);
check('命中带文件与行号', Boolean(searched.hits[0].relative && searched.hits[0].line > 0), true);

store.close();
rmSync(dir, { recursive: true, force: true });
console.log("\n共 " + failures + " 项失败");
process.exit(failures ? 1 : 0);
