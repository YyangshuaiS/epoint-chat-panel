/**
 * 配置项自检：白名单、校验、夹取、持久化往返与路径解析。
 *
 * 运行：node scripts/selftest-config.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store/db.js';
import {
  resolveConfig,
  applyConfigPatch,
  configSnapshot,
  CONFIG_FIELDS
} from '../src/config.js';
import { dataDir, dbPath } from '../src/paths.js';

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望 ${JSON.stringify(expected)} 实际 ${JSON.stringify(actual)}`}`);
}

// 1. 默认配置包含新增的位置项
const config = resolveConfig({});
check('默认数据目录留空（自动探测）', config.dataDir, '');
check('默认数据库留空（自动探测）', config.dbPath, '');
check('可配置字段数量', CONFIG_FIELDS.length > 20, true);

// 2. 数字夹取
applyConfigPatch(config, { syncIntervalSec: 5, perDayTasks: 99 });
check('同步间隔夹到下限', config.syncIntervalSec, 15);
check('任务条数夹到上限', config.perDayTasks, 20);

// 3. 非法枚举被拒绝且不写入
const bad = applyConfigPatch(config, { llmReasoningEffort: 'ultra' });
check('非法推理档报错', bad.errors.length, 1);
check('拒绝后保持原值', config.llmReasoningEffort, 'low');

// 4. JSON 字段归一化
const project = applyConfigPatch(config, {
  projects: [{ id: 'linyi', name: '临沂', aliases: ['临沂'], keywords: ['26GCXM'] }]
});
check('项目映射写入成功', project.errors, []);
check('项目 id 保留', config.projects[0].id, 'linyi');
check('项目缺失路径补空串', config.projects[0].repoProject, '');
const badJson = applyConfigPatch(config, { projects: 'not-json' });
check('非法 JSON 报错', badJson.errors.length, 1);

// 5. 路径解析
check('数据目录默认值', dataDir('').endsWith('epoint-chat-panel'), true);
check('数据目录可自定义', dataDir('D:/tmp/panel'), 'D:/tmp/panel');
check('数据库按目录解析', dbPath('D:/tmp/panel', ''), join('D:/tmp/panel', 'panel.db'));
check('数据库按文件解析', dbPath('D:/tmp/a.db', ''), 'D:/tmp/a.db');

// 6. 持久化往返：面板保存 → 重启读取
const dir = mkdtempSync(join(tmpdir(), 'epcp-config-'));
const store = await openStore(join(dir, 'test.db'));
applyConfigPatch(config, { syncIntervalSec: 45, mcpPort: 9600 });
store.run(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  'runtimeConfig',
  JSON.stringify(configSnapshot(config))
);
const reloaded = resolveConfig({});
const savedRaw = store.get("SELECT value FROM settings WHERE key = 'runtimeConfig'");
applyConfigPatch(reloaded, JSON.parse(savedRaw.value));
check('重载后同步间隔恢复', reloaded.syncIntervalSec, 45);
check('重载后端口恢复', reloaded.mcpPort, 9600);
check('重载后项目映射恢复', reloaded.projects[0].id, 'linyi');

// 7. 白名单外字段不生效
applyConfigPatch(config, { evilField: 1 });
check('白名单外字段被忽略', config.evilField, undefined);

store.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n共 ${failures} 项失败`);
process.exit(failures ? 1 : 0);
