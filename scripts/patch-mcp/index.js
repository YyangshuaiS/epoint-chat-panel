#!/usr/bin/env node
/**
 * EpointMsg 客户端 MCP 发送补丁 · 命令行入口
 *
 *   node scripts/patch-mcp/status.js           查看补丁状态
 *   node scripts/patch-mcp/apply.js            打补丁（会先备份，需关闭客户端）
 *   node scripts/patch-mcp/apply.js --force    客户端未关闭时强制尝试
 *   node scripts/patch-mcp/apply.js --no-backup 跳过备份（不推荐）
 *   node scripts/patch-mcp/revert.js           从最近一次备份回滚
 *   node scripts/patch-mcp/revert.js --list    列出备份
 *
 * 打补丁会重写客户端 resources/app.asar：新增 send_message 工具与渲染进程发送实现。
 */
import { readAsar, writeAsar, readText, backupAsar, listBackups, exists } from './asar.js';
import { PATCHES, applyEdit } from './patches.js';
import { detectClient, inspectClientRunning, stopClient } from './client-detect.js';
import { renameSync, unlinkSync, copyFileSync } from 'node:fs';
import { validateAsar } from './validate.js';

/**
 * 统一换行：锚点统一用 \n 书写，源码可能是 CRLF。
 * 返回 { work, eol } 用于还原。
 */
function normalizeEol(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { work: text.replace(/\r\n/g, '\n'), eol };
}

function fail(message) {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

function pickClient() {
  const client = detectClient(process.env.EPOINT_MSG_DIR);
  if (!client) {
    fail(
      '未找到 EpointMsg 客户端（需要 resources/app.asar）。\n' +
        '可用环境变量 EPOINT_MSG_DIR 指定安装目录，例如：\n' +
        '  set EPOINT_MSG_DIR=C:\\Users\\you\\AppData\\Local\\Programs\\EpointMsg'
    );
  }
  return client;
}

function statusOf(client) {
  const asar = readAsar(client.asar);
  const result = [];
  for (const patch of PATCHES) {
    const entry = asar.entries.find((item) => item.path === patch.file);
    if (!entry) {
      result.push({ file: patch.file, state: 'missing', detail: '客户端版本不同，找不到该文件' });
      continue;
    }
    const text = readText(asar, entry);
    const applied = patch.applied(text);
    const upgraded = applied && patch.upgraded ? patch.upgraded(text) : true;
    result.push({ file: patch.file, state: applied ? 'applied' : 'pending', upgrade: applied && !upgraded, detail: '' });
  }
  return { client, result, entries: asar.entries.length };
}

async function commandStatus() {
  const client = pickClient();
  const { result, entries } = statusOf(client);
  console.log(`客户端目录：${client.dir}`);
  console.log(`app.asar：${(client.size / 1024 / 1024).toFixed(1)} MB，${entries} 个文件节点`);
  const backups = listBackups(client.dir);
  console.log(`备份：${backups.length ? backups[0] : '无'}`);
  const running = await inspectClientRunning();
  console.log(`客户端进程：${running.running ? (running.pids.length ? 'PID ' + running.pids.join(',') : '端口占用中') : '未运行'}`);
  console.log('');
  let allApplied = true;
  for (const item of result) {
    const mark = item.state === 'applied' ? '✓' : '✗';
    if (item.state !== 'applied') allApplied = false;
    console.log(`${mark} ${item.file} — ${item.state === 'applied' ? (item.upgrade ? '已打补丁（可升级到带发送白名单的版本）' : '已打补丁') : item.state === 'missing' ? item.detail : '未打补丁'}`);
  }
  console.log('');
  console.log(allApplied ? '结论：发送补丁已就绪，面板可以直接发送消息。' : '结论：还需要运行 apply.js 打补丁。');
  process.exit(allApplied ? 0 : 2);
}

async function commandApply(flags) {
  const client = pickClient();
  const running = await inspectClientRunning();
  if (running.running && !flags.dryRun) {
    if (!flags.force) {
      console.error(`\n客户端正在运行（${running.pids.length ? 'PID ' + running.pids.join(',') : 'MCP 端口占用'}）`);
      const answer = process.env.EPOINT_PATCH_AUTO_KILL === '1';
      if (!answer) {
        fail(
          '请先完全退出 EpointMsg 客户端再执行（Windows 会锁定 app.asar）。\n' +
            '确认要自动结束进程时，加 --force 参数重试。'
        );
      }
    }
    const killed = await stopClient();
    if (killed.length) console.log(`已结束客户端进程：PID ${killed.join(',')}`);
    // 等文件锁释放
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await inspectClientRunning()).running) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if ((await inspectClientRunning()).running) fail('客户端仍在运行（进程或 MCP 端口未释放），放弃打补丁');
  }

  const { result } = statusOf(client);
  const pending = result.filter((item) => item.state === 'pending');
  if (!pending.length) {
    console.log('补丁已经全部就绪，无需重复打补丁。');
    return;
  }
  if (result.some((item) => item.state === 'missing')) {
    fail(`客户端版本与补丁不匹配：${result.filter((item) => item.state === 'missing').map((item) => item.file).join('、')} 不存在。`);
  }

  const backup = flags.noBackup ? null : backupAsar(client.asar, client.dir);
  if (backup) console.log(`已备份：${backup}`);

  const asar = readAsar(client.asar);
  const overrides = new Map();
  const report = [];

  for (const patch of PATCHES) {
    const entry = asar.entries.find((item) => item.path === patch.file);
    if (!entry) fail(`找不到 ${patch.file}`);
    const original = readText(asar, entry);
    if (patch.applied(original)) {
      report.push({ file: patch.file, state: 'skipped', detail: '已是最新' });
      continue;
    }
    const { work, eol } = normalizeEol(original);
    let text = work;
    const appliedEdits = [];
    for (const edit of patch.edits) {
      const result = applyEdit(text, edit);
      if (!result.ok) {
        fail(`补丁锚点缺失（${patch.file} · ${edit.name}）。客户端可能已升级，请更新 patches.js。`);
      }
      if (result.text === text) fail(`补丁写入无效（${patch.file} · ${edit.name}）`);
      text = result.text;
      appliedEdits.push(edit.name);
    }
    // 还原换行
    const restored = eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
    overrides.set(patch.file, Buffer.from(restored, 'utf8'));
    report.push({ file: patch.file, state: 'patched', detail: appliedEdits.join('、') });
  }

  // 写回：先写临时文件并校验，再原子替换（Windows 下文件可能仍被占用，带重试）
  const tempPath = `${client.asar}.tmp`;
  try {
    writeAsar(tempPath, overrides, client.asar);
    const verify = readAsar(tempPath);
    if (verify.entries.length !== asar.entries.length) {
      throw new Error(`打包后文件数不一致（${verify.entries.length} != ${asar.entries.length}）`);
    }
    for (const patch of PATCHES) {
      const entry = verify.entries.find((item) => item.path === patch.file);
      if (!entry) throw new Error(`打包后缺少 ${patch.file}`);
      if (!patch.applied(readText(verify, entry))) throw new Error(`打包后 ${patch.file} 校验失败`);
    }
    // 深度结构校验：边界、重叠、完整性、补丁标记
    const validation = validateAsar(tempPath, {
      expectEntries: asar.entries.length,
      patchMarks: [
        { file: '/src/modules/mcp/mcp-tools.js', marks: ["name: 'send_message'", 'mcp:send-message'] },
        { file: '/src/modules/mcp/mcp.render.js', marks: ['sendMessageFromSDK', 'mcp:send-message'] },
        { file: '/src/modules/mcp/mcp-allowlist.js', marks: ['isSendAllowed', 'mcpSendAllowlist'] }
      ]
    });
    if (!validation.ok) {
      throw new Error('打包结果结构校验失败：' + validation.errors.slice(0, 5).join('；'));
    }
    if (validation.warnings.length) {
      console.log('结构校验提示：' + validation.warnings.join('；'));
    }
  } catch (error) {
    if (exists(tempPath)) {
      try { unlinkSync(tempPath); } catch { /* 清理失败不掩盖原始错误 */ }
    }
    fail(error instanceof Error ? error.message : String(error));
  }

  if (flags.dryRun) {
    console.log('\n[--dry-run] 结构校验通过，未替换客户端文件。');
    console.log('临时文件：' + tempPath);
    return;
  }

  // 等待文件句柄释放后再替换
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let waited = 0; waited < 12000 && (await inspectClientRunning()).running; waited += 500) {
    await sleep(500);
  }

  // 优先原子 rename；Windows 上若文件被共享读打开（EBUSY）则退回原地覆写
  for (let waited = 0; waited < 12000 && (await inspectClientRunning()).running; waited += 500) {
    await sleep(500);
  }

  let replaced = false;
  let lastError = null;
  const asidePath = `${client.asar}.bak-live`;
  for (let attempt = 1; attempt <= 4 && !replaced; attempt += 1) {
    try {
      if (exists(asidePath)) unlinkSync(asidePath);
      renameSync(client.asar, asidePath);
      try {
        renameSync(tempPath, client.asar);
        replaced = true;
      } catch (renameError) {
        try { renameSync(asidePath, client.asar); } catch { /* 交由错误信息暴露 */ }
        throw renameError;
      }
      try { unlinkSync(asidePath); } catch { /* 旧文件留待下次清理 */ }
    } catch (error) {
      lastError = error;
      if (error && (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES')) break;
      await sleep(1200);
    }
  }

  if (!replaced) {
    // 原地覆写：open('r+') 可写但 rename 被拒时的兜底路径
    try {
      const { readFileSync, openSync, ftruncateSync, writeSync, fsyncSync, closeSync } = await import('node:fs');
      const data = readFileSync(tempPath);
      const fd = openSync(client.asar, 'r+');
      try {
        ftruncateSync(fd, 0);
        writeSync(fd, data, 0, data.length, 0);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      replaced = true;
      console.log('（app.asar 被共享读占用，已改用原地覆写）');
    } catch (overwriteError) {
      lastError = overwriteError;
    }
  }

  if (!replaced) {
    try { if (exists(tempPath)) unlinkSync(tempPath); } catch { /* 忽略 */ }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    fail(`无法写入 app.asar（${message}）。请关闭客户端后重试；必要时用 ${backup || '备份'} 回滚。`);
  }
  try { if (exists(tempPath)) unlinkSync(tempPath); } catch { /* 忽略 */ }

  console.log('\n补丁完成：');
  for (const item of report) {
    console.log(`  ${item.state === 'patched' ? '✓' : '·'} ${item.file} — ${item.detail || item.state}`);
  }
  console.log('\n请重新启动 EpointMsg 客户端，然后在面板里点「刷新」确认状态。');
}

async function commandRevert(flags) {
  const client = pickClient();
  const backups = listBackups(client.dir);
  if (flags.list) {
    console.log(backups.length ? backups.join('\n') : '没有备份');
    return;
  }
  if (!backups.length) fail('没有可用的备份，无法回滚');
  const running = await inspectClientRunning();
  if (running.running) fail('请先退出客户端再回滚');
  copyFileSync(backups[0], client.asar);
  console.log(`已从 ${backups[0]} 回滚 app.asar`);
  console.log('请重新启动 EpointMsg 客户端。');
}

const [command = 'status', ...rest] = process.argv.slice(2);
const flags = {
  force: rest.includes('--force'),
  noBackup: rest.includes('--no-backup'),
  dryRun: rest.includes('--dry-run'),
  list: rest.includes('--list')
};

if (command === 'status') await commandStatus();
else if (command === 'apply') await commandApply(flags);
else if (command === 'revert') await commandRevert(flags);
else {
  console.error(`未知命令：${command}\n可用：status | apply | revert`);
  process.exit(1);
}
