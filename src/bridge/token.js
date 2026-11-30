/**
 * setting_rong.json 里 mcpToken 的解密。
 *
 * 客户端把令牌按 AES-256-CBC 加密后落盘，格式 `v1:<base64 iv>:<base64 ct>`，
 * 密钥 = sha256('msgmcp')。与客户端 src/modules/mcp/crypto.js 一致。
 * 解密只发生在内存中，不写入任何文件或日志。
 */
import { readFileSync, statSync } from 'node:fs';
import { createHash, createDecipheriv } from 'node:crypto';

const KEY = createHash('sha256').update('msgmcp').digest();
const ALGO = 'aes-256-cbc';

/** 解密封装字符串。 */
export function decryptToken(envelope) {
  const parts = String(envelope || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('令牌封装格式不正确');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const data = Buffer.from(parts[2], 'base64');
  const decipher = createDecipheriv(ALGO, KEY, iv);
  const out = Buffer.concat([decipher.update(data), decipher.final()]);
  return out.toString('utf8');
}

function readSettingsFile(path) {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

/**
 * 从 setting_rong.json 读取并解密 mcpToken。
 * 老版本可能存明文（纯 hex），此时直接返回。
 */
export function readMcpToken(settingPath) {
  const data = readSettingsFile(settingPath);
  const stored = data.mcpToken || data.mcp_token || data.token;
  if (!stored || typeof stored !== 'string') {
    throw new Error('setting_rong.json 中没有 mcpToken（请先在客户端设置页开启本机 MCP 服务）');
  }
  if (stored.startsWith('v1:') && stored.split(':').length === 3) {
    return decryptToken(stored);
  }
  return stored;
}

function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** 只在内存中缓存令牌；文件变化时重新读。 */
export function createTokenProvider(resolvePath) {
  let cache = { path: null, stamp: -1, token: '' };
  return function getToken() {
    const path = resolvePath();
    if (!path) throw new Error('未找到 EpointMsg 的 setting_rong.json，请确认客户端已登录');
    const stamp = mtimeOf(path);
    if (cache.path === path && cache.stamp === stamp) return cache.token;
    const token = readMcpToken(path);
    cache = { path, stamp, token };
    return token;
  };
}
