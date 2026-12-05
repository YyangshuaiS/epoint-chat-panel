/**
 * 「人员与项目」配置接口自检（2026-12-03）。
 *
 * 覆盖：设置页人员绑定读取、保存（字符串/对象/别名/去重）、非法输入拒绝、
 * 保存后按人员判定立刻生效、保存时重算存量事项归属、持久化到 runtimeConfig。
 *
 * 运行：node scripts/selftest-member-config.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import { resolveConfig } from '../src/config.js';
import { ItemEngine } from '../src/engine/item-engine.js';
import { createApi } from '../src/api/routes.js';

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (ok ? '' : '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)));
}

const dir = mkdtempSync(join(tmpdir(), 'epcp-bindings-'));
const store = await openStore(join(dir, 'test.db'));
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', ?)", 'u_me');
store.run("INSERT INTO settings (key, value) VALUES ('selfName', ?)", '张工');

// 一个私聊会话（对方=张三）+ 一份代码目录，用于验证保存后判定与检索
store.run(
  'INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status, last_msg_time, updated_at) VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?)',
  '1_u_zhangsan', 1, 'u_zhangsan', '张三', Date.now(), Date.now()
);
const codeDir = join(dir, 'code');
mkdirSync(join(codeDir, 'src', 'main', 'java'), { recursive: true });
writeFileSync(join(codeDir, 'src', 'main', 'java', 'LoginService.java'), 'public class LoginService {\n  // NullPointerException 复现\n}\n', 'utf8');

const config = resolveConfig({
  projects: [
    { id: 'demo', name: '演示项目', repoProject: codeDir, members: [] },
    { id: 'other', name: '另一个项目', repoProject: codeDir }
  ]
});
const logger = { info() {}, warn: () => {}, error: () => {} };
const syncer = { myUserId: () => 'u_me' };
const items = new ItemEngine({ store, config, llm: {}, logger, syncer });
const api = createApi({
  ctx: null,
  config,
  store,
  bridge: { ping: async () => ({ ok: true }) },
  syncer,
  digest: null,
  todo: null,
  items,
  report: null,
  caseRunner: null,
  sender: null,
  llm: { selection: () => null, available: () => false },
  patchStatus: async () => ({}),
  logger
});

// 1. 初始状态
let settings = await api({ op: 'getSettings', args: {} });
check('初始没有人员绑定', settings.ok && settings.data.memberBindings, []);
check('初始项目 members 为空', settings.ok && settings.data.projects[0].members, []);
check('设置页暴露按人员开关', settings.ok && settings.data.fields.some((field) => field.key === 'projectByMember'), true);

// 2. 非法输入
const badProject = await api({ op: 'saveMemberBindings', args: { bindings: [{ projectId: 'nope', name: '张三' }] } });
check('未知项目被拒绝', badProject.ok, false);
const blankMember = await api({ op: 'saveMemberBindings', args: { bindings: [{ projectId: 'demo', name: '   ' }] } });
check('空人员被拒绝', blankMember.ok, false);
const tooMany = await api({ op: 'saveMemberBindings', args: { bindings: new Array(501).fill({ projectId: 'demo', name: 'x' }) } });
check('超过上限被拒绝', tooMany.ok, false);

// 3. 保存三种形态
const saved = await api({
  op: 'saveMemberBindings',
  args: {
    bindings: [
      { projectId: 'demo', name: '张三' },
      { projectId: 'demo', userId: 'u_xm', name: '小明', aliases: ['小明明'] },
      { projectId: 'other', name: '老王' }
    ]
  }
});
check('保存人员绑定成功', saved.ok, true);
check('保存后总条数', saved.ok && saved.data.count, 3);
check('纯姓名成员存成字符串', config.projects[0].members[0], '张三');
check('带 userId 成员存成对象', config.projects[0].members[1], { userId: 'u_xm', name: '小明', aliases: ['小明明'] });
check('另一个项目也写入', config.projects[1].members, ['老王']);

settings = await api({ op: 'getSettings', args: {} });
const bindings = settings.ok ? settings.data.memberBindings : [];
check('设置页返回 3 条绑定', bindings.length, 3);
const xiaoming = bindings.find((item) => item.userId === 'u_xm');
check('绑定带项目名', xiaoming && xiaoming.projectName, '演示项目');
check('绑定带别名', xiaoming && xiaoming.aliases, ['小明明']);
check('绑定带展示名', xiaoming && xiaoming.label, '小明');

// 4. 去重与覆盖语义（整份列表提交，未出现的即删除）
const deduped = await api({
  op: 'saveMemberBindings',
  args: { bindings: [{ projectId: 'demo', name: '张三' }, { projectId: 'demo', name: '张三' }] }
});
check('重复人员被去重', deduped.ok && deduped.data.count, 1);
check('未提交的项目成员被清空', config.projects[1].members, []);

// 5. 保存后按人员判定立刻生效
const byConversation = await api({ op: 'codeSearch', args: { conversationId: '1_u_zhangsan', pattern: 'NullPointerException' } });
check('按会话人员定位到项目', byConversation.ok && byConversation.data.project.id, 'demo');
check('代码检索命中项目源码', byConversation.ok && byConversation.data.hits.length, 1);
check('codeSearch 命中带层标签', byConversation.ok && byConversation.data.hits[0].layer, 'project');
const emptyPattern = await api({ op: 'codeSearch', args: { projectId: 'demo', pattern: '   ' } });
check('codeSearch 拒绝空关键字', emptyPattern.ok, false);

// 6. 保存时重算存量事项归属
store.run(
  "INSERT INTO todos (id, conversation_id, title, summary, project_id, project_source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '', 'open', ?, ?)",
  'todo-backfill', '1_u_zhangsan', '存量事项', '历史遗留', 'wuxi', Date.now(), Date.now()
);
const reassign = await api({ op: 'saveMemberBindings', args: { bindings: [{ projectId: 'demo', name: '张三' }] } });
check('保存时触发存量回填', reassign.ok && reassign.data.backfill.updated >= 1, true);
const reassigned = store.get('SELECT project_id, project_source, project_member FROM todos WHERE id = ?', 'todo-backfill');
check('存量事项项目被纠正', reassigned && reassigned.project_id, 'demo');
check('存量事项来源为人员', reassigned && reassigned.project_source, 'member');
check('存量事项记录人员', reassigned && reassigned.project_member, '张三');

// 7. 持久化到 runtimeConfig
const runtime = store.get("SELECT value FROM settings WHERE key = 'runtimeConfig'");
const runtimeProjects = runtime ? JSON.parse(runtime.value).projects : [];
check('人员绑定已持久化', runtimeProjects[0].members, ['张三']);

// 8. 审计留痕
const auditRow = store.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'settings.projectMembers'");
check('保存写入审计', auditRow && Number(auditRow.n) > 0, true);

// 9. 与 JSON 编辑等价：两条路径读写同一份 projects[].members，且都触发存量回填
store.run("UPDATE todos SET project_id = 'wuxi', project_source = '', project_member = '' WHERE id = 'todo-backfill'");
const currentForJson = await api({ op: 'getSettings', args: {} });
const jsonReassign = await api({ op: 'updateConfig', args: { values: { projects: currentForJson.data.values.projects } } });
check('JSON 改项目映射也触发存量回填', jsonReassign.ok && Number(jsonReassign.data.reassigned || 0) >= 1, true);
const afterJsonReassign = store.get('SELECT project_id, project_source FROM todos WHERE id = ?', 'todo-backfill');
check('JSON 回填后项目正确', afterJsonReassign && afterJsonReassign.project_id, 'demo');
const current = await api({ op: 'getSettings', args: {} });
const jsonSave = await api({ op: 'updateConfig', args: { values: { projects: current.data.values.projects } } });
check('JSON 方式保存项目成功', jsonSave.ok, true);
const afterJson = await api({ op: 'getSettings', args: {} });
check('JSON 保存后成员不丢', afterJson.data.memberBindings.length, 1);
const withNew = current.data.values.projects.map((project, index) => (index === 0
  ? Object.assign({}, project, { members: ['张三', '李四'] })
  : project));
const jsonAdd = await api({ op: 'updateConfig', args: { values: { projects: withNew } } });
check('JSON 方式新增成员成功', jsonAdd.ok, true);
const afterAdd = await api({ op: 'getSettings', args: {} });
check('卡片能读到 JSON 新增的成员', afterAdd.data.memberBindings.map((item) => item.label), ['张三', '李四']);
const roundTrip = await api({
  op: 'saveMemberBindings',
  args: {
    bindings: afterAdd.data.memberBindings.map((item) => ({
      projectId: item.projectId,
      userId: item.userId,
      name: item.name,
      aliases: item.aliases
    }))
  }
});
check('卡片保存与 JSON 数据能互相接续', roundTrip.ok && roundTrip.data.count, 2);

store.close();
rmSync(dir, { recursive: true, force: true });
console.log('\n共 ' + failures + ' 项失败');
process.exit(failures ? 1 : 0);
