#!/usr/bin/env node
/** 客户端定位与进程检测（patch-mcp 共用）。 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { connect } from 'node:net';

const CANDIDATES = [
  process.env.EPOINT_MSG_DIR,
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'EpointMsg') : '',
  'C:/Program Files/EpointMsg',
  'C:/Program Files (x86)/EpointMsg',
  'D:/APP/EpointMsg',
  'E:/APP/EpointMsg'
].filter(Boolean);

/** 找到含 resources/app.asar 的客户端目录。 */
export function detectClient(explicit) {
  const list = explicit ? [explicit, ...CANDIDATES] : CANDIDATES;
  for (const dir of list) {
    if (!dir) continue;
    const asar = join(dir, 'resources', 'app.asar');
    if (existsSync(asar)) {
      return { dir, asar, unpacked: `${asar}.unpacked`, size: statSync(asar).size };
    }
  }
  return null;
}

/**
 * 端口是否在监听（客户端内置 MCP 默认 9527）。
 * 比进程名可靠：进程名可能是中文、tasklist 输出还受控制台编码影响。
 */
export function isPortOpen(host = '127.0.0.1', port = Number(process.env.EPOINT_MCP_PORT) || 9527) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

/** 用 PowerShell 找可执行路径在客户端目录下的进程。 */
function clientProcessIds() {
  const script =
    "Get-Process | Where-Object { $_.Path -like '*\\EpointMsg\\*' } | Select-Object -ExpandProperty Id";
  try {
    const out = execSync(`powershell -NoProfile -Command "${script}"`, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return out
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((id) => Number.isInteger(id) && id > 0);
  } catch {
    return [];
  }
}

/** 客户端是否在运行：返回 { running, pids, viaPort }。 */
export async function inspectClientRunning() {
  const pids = clientProcessIds();
  const portOpen = await isPortOpen();
  return { running: pids.length > 0 || portOpen, pids, viaPort: portOpen };
}

/** 结束客户端进程（尽力而为）。 */
export async function stopClient() {
  const pids = clientProcessIds();
  for (const pid of pids) {
    try {
      execSync(`taskkill /PID ${pid} /F /T`, { stdio: 'ignore', windowsHide: true });
    } catch {
      /* 忽略：可能权限不足或已退出 */
    }
  }
  return pids;
}

/** 同步版本的简单判断（供旧调用点使用）。 */
export function isClientRunning() {
  return clientProcessIds();
}
