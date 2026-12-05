/**
 * 任务清单来源自检：临时库 + mock 模型，不接触真实聊天与导出目录。
 * 运行：node scripts/selftest-report.mjs
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store/db.js';
import { ReportEngine } from '../src/engine/report.js';

const dir = mkdtempSync(join(tmpdir(), 'epcp-report-'));
const store = await openStore(join(dir, 'report.db'));
store.run("INSERT INTO settings (key, value) VALUES ('myUserId', 'u_me')");
const date = new Date();
date.setHours(10, 0, 0, 0);
const sentTime = date.getTime();
const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

store.run("INSERT INTO conversations (id, conversation_type, target_id, title) VALUES ('1_huang', 1, 'huang', '黄钦')");
store.run("INSERT INTO conversations (id, conversation_type, target_id, title) VALUES ('3_linyi', 3, 'linyi', '临沂档案沟通群')");
store.run(`INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, content_text, sent_time)
  VALUES ('m-private', 1, '1_huang', 'u_me', '我', 1, '样式问题我先核对页面和上传配置', ?)`, sentTime);
store.run(`INSERT INTO messages (message_uid, message_id, conversation_id, sender_id, sender_name, direction, content_text, sent_time)
  VALUES ('m-group', 2, '3_linyi', 'u_me', '我', 1, '电子件 SQL 已补充附件关联条件', ?)`, sentTime + 1000);

const generationCalls = [];
const llm = {
  async completeJson(request) {
    generationCalls.push({ ...request });
    const { system, prompt } = request;
    if (String(system).includes('sourceMessageUids') || prompt.includes('"uid"')) {
      throw new Error('任务生成逻辑不应引入来源绑定');
    }
    return [
      { title: '排查样式上传问题', content: '核对页面样式与上传配置，明确下一步需要补充的信息。', sourceMessageUids: ['m-private', 'fake-uid'] },
      { title: '完善电子件查询', content: '补充电子件 SQL 的附件关联条件，并反馈给项目组继续验证。', sourceMessageUids: ['m-group'] }
    ];
  }
};
const logger = { info() {}, warn() {}, error() {} };
const report = new ReportEngine({ store, config: { perDayTasks: 2 }, llm, logger });
let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)));
}

const generated = await report.generate({ from: day, to: day, perDay: 2, includeWeekend: true });
check('每天生成两条任务', generated.items.length, 2);
check('任务生成使用无推理档', generationCalls[0].reasoningEffort, 'none');
check('任务生成有足够输出预算', generationCalls[0].maxTokens >= 16000, true);
check('任务名称保持原生成逻辑', generated.items[0].title, '排查样式上传问题');
check('工作内容保持原生成逻辑', generated.items[0].content, '核对页面样式与上传配置，明确下一步需要补充的信息。');
const sys = String(generationCalls[0].system);
check('提示词要求工作日报口径', sys.includes('工作日报'), true);
check('提示词禁止对话式叙述', sys.includes('禁止对话式叙述'), true);
check('提示词禁止出现人称', sys.includes('不出现人称'), true);
check('提示词给出正反示例', sys.includes('不合格：') && sys.includes('合格：'), true);
const payloadText = generationCalls[0].prompt;
check('素材不带对方姓名', payloadText.includes('黄钦'), false);
check('素材上下文不用人名标记', payloadText.includes('"who"'), true);

// 条数不足时不再凑数合并（历史上会把几条标题缝进同一段正文）
const many = await report.generate({ from: day, to: day, perDay: 1, includeWeekend: true });
check('超出上限只截断不拼标题', many.items.length, 2);
check('截断后正文不含其它任务标题拼接', many.items.some((item) => item.content.includes('；完善电子件查询')), false);
check('私聊任务显示具体联系人', generated.items[0].sourceLabel, '私聊 · 黄钦');
check('群组任务显示具体群名', generated.items[1].sourceLabel, '群组 · 临沂档案沟通群');
check('模型额外来源字段不参与归因', (generated.items[0].sources || []).length, 1);
check('私聊来源结构完整', generated.items[0].sources[0], { conversationId: '1_huang', conversationType: 1, title: '黄钦', label: '私聊 · 黄钦' });
check('按天数据与条目来源一致', generated.days[day][1].sourceLabel, '群组 · 临沂档案沟通群');
const stored = store.get('SELECT source_msg_uids AS sources FROM task_items WHERE report_id = ? AND seq = 1', generated.id);
check('持久化只保留真实消息 UID', JSON.parse(stored.sources), { v: 1, uids: ['m-private'] });

const csv = report.export(generated.id, 'csv', dir);
const csvText = readFileSync(csv.path, 'utf8');
check('CSV 增加来源列表头', csvText.includes('序号,任务名称,来源,工作内容,日期'), true);
check('CSV 带来源名称', csvText.includes('私聊 · 黄钦') && csvText.includes('群组 · 临沂档案沟通群'), true);
const xlsx = report.export(generated.id, 'excel', dir);
const xlsxText = readFileSync(xlsx.path).toString('utf8');
check('Excel 包含来源列与名称', xlsxText.includes('来源') && xlsxText.includes('私聊 · 黄钦') && xlsxText.includes('群组 · 临沂档案沟通群'), true);
const markdown = report.export(generated.id, 'markdown', dir);
check('Markdown 带来源', readFileSync(markdown.path, 'utf8').includes('来源：私聊 · 黄钦'), true);

const noSourceEngine = new ReportEngine({
  store,
  config: { perDayTasks: 1 },
  llm: { async completeJson() { return [{ title: '核对来源缺失', content: '模型没有给出可回查的消息 UID，本项不应猜测来源。' }]; } },
  logger
});
const noSource = await noSourceEngine.generate({ from: day, to: day, perDay: 1, includeWeekend: true });
check('多会话无有效依据不伪造来源', noSource.items[0].sourceLabel, '来源待核对');
check('来源缺失时导出仍可读', noSourceEngine.export(noSource.id, 'csv', dir).path.length > 0, true);

const legacyId = 'legacy-report';
store.run("INSERT INTO task_reports (id, from_date, to_date, params_json, status, version, created_at) VALUES (?, ?, ?, '{}', 'draft', 99, ?)", legacyId, day, day, Date.now());
store.run("INSERT INTO task_items (id, report_id, day, seq, title, content, source_msg_uids) VALUES ('legacy-item', ?, ?, 1, '旧版任务', '旧版来源只是当天消息汇总', ?)", legacyId, day, JSON.stringify(['m-private', 'm-group']));
const legacy = report.get(legacyId);
check('旧版数组来源不冒充真实来源', legacy.items[0].sources, []);
check('旧版清单提示重新生成', legacy.items[0].sourceLabel, '来源待核对（旧版清单）');

const beforeFailure = store.get('SELECT COUNT(*) AS n FROM task_reports').n;
const failingEngine = new ReportEngine({
  store,
  config: { perDayTasks: 2 },
  llm: { async completeJson() { throw new Error('模型返回了空内容（max-tokens）'); } },
  logger
});
let failureMessage = '';
try {
  await failingEngine.generate({ from: day, to: day, perDay: 2, includeWeekend: true });
} catch (error) {
  failureMessage = error instanceof Error ? error.message : String(error);
}
check('模型失败时明确报错', failureMessage.includes('生成') && failureMessage.includes('重试'), true);
check('模型失败时不写入按人兜底清单', store.get('SELECT COUNT(*) AS n FROM task_reports').n, beforeFailure);

console.log(`\n共 ${failures} 项失败`);
store.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
