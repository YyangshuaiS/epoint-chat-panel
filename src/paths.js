/**
 * 数据目录与客户端路径解析。
 *
 * 数据目录优先使用 $DSH_HOME（与 Harness 用户数据同根），
 * 其次 $DSH_PROFILE_DIR，最后 userprofile 下的 .dsh。
 */
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

/** Harness 用户数据根目录。 */
export function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME;
  const home = homedir() || (userInfo && userInfo().homedir) || process.cwd();
  return join(home, '.dsh');
}

/**
 * 插件自有数据目录。
 * @param {string} [configured] 配置项 dataDir；空则用 <DSH_HOME>/epoint-chat-panel
 */
export function dataDir(configured) {
  const custom = String(configured || '').trim();
  if (custom) return custom;
  return join(dshHome(), 'epoint-chat-panel');
}

/**
 * SQLite 数据库路径。
 * @param {string} [configured] 配置项 dbPath；以 .db 结尾视为文件，否则视为目录
 * @param {string} [configuredDataDir] 配置项 dataDir
 */
export function dbPath(configured, configuredDataDir) {
  const custom = String(configured || '').trim();
  if (custom) return /\.db$/i.test(custom) ? custom : join(custom, 'panel.db');
  if (process.env.EPOINT_CHAT_PANEL_DB) return process.env.EPOINT_CHAT_PANEL_DB;
  return join(dataDir(configuredDataDir), 'panel.db');
}

/** 客户端候选安装目录（不同版本/用户安装位置不同）。 */
export function clientCandidates() {
  const local = process.env.LOCALAPPDATA || '';
  const list = [
    process.env.EPOINT_MSG_DIR || '',
    local ? join(local, 'Programs', 'EpointMsg') : '',
    'C:/Program Files/EpointMsg',
    'C:/Program Files (x86)/EpointMsg',
    'D:/APP/EpointMsg',
    'E:/APP/EpointMsg'
  ].filter(Boolean);
  return list;
}

/** setting_rong.json 候选路径。 */
export function settingCandidates(clientDir) {
  const roaming = process.env.APPDATA || '';
  const list = [];
  if (roaming) list.push(join(roaming, 'EpointMsg', 'setting_rong.json'));
  if (clientDir) list.push(join(clientDir, 'setting_rong.json'), join(clientDir, 'resources', 'setting_rong.json'));
  list.push(join(dshHome(), 'setting_rong.json'));
  return list;
}

/** 探测客户端安装目录（含 resources/app.asar 的那个）。 */
export function detectClientDir(configured) {
  const candidates = configured ? [configured, ...clientCandidates()] : clientCandidates();
  for (const dir of candidates) {
    if (!dir) continue;
    if (existsSync(join(dir, 'resources', 'app.asar'))) return { dir, asar: join(dir, 'resources', 'app.asar') };
  }
  return null;
}

/** 探测 setting_rong.json。 */
export function detectSettingPath(configured, clientDir) {
  const candidates = configured ? [configured, ...settingCandidates(clientDir)] : settingCandidates(clientDir);
  for (const file of candidates) {
    if (file && existsSync(file)) return file;
  }
  return null;
}
