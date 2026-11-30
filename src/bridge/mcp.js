/**
 * EpointMsg 客户端 MCP 客户端（streamable-http，无状态）。
 *
 * 协议事实（来自客户端 src/modules/mcp 实现）：
 * - POST /mcp，JSON-RPC 2.0，无状态，不需要 initialize 握手；
 * - 鉴权走 `Authorization: Bearer <mcpToken>`；
 * - 无 Origin 头（本进程非浏览器）时服务端放行；
 * - 响应为 JSON（请求头不带 text/event-stream 时）；
 * - 工具结果包在 result.content[0].text 的 JSON 字符串里。
 */
import { createTokenProvider } from './token.js';
import { detectSettingPath } from '../paths.js';

const DEFAULT_TIMEOUT = 20000;

export class McpBridge {
  constructor(config, resolvePaths) {
    this.config = config;
    this.resolvePaths = resolvePaths;
    this.getToken = createTokenProvider(() => {
      const paths = this.resolvePaths();
      return detectSettingPath(paths.settingPath, paths.clientDir);
    });
    this.nextId = 1;
    this.lastOkAt = 0;
    this.lastError = null;
  }

  get baseUrl() {
    const host = this.config.mcpHost || '127.0.0.1';
    const port = this.config.mcpPort || 9527;
    return `http://${host}:${port}/mcp`;
  }

  /** 原始 JSON-RPC 调用。 */
  async rpc(method, params, timeout = DEFAULT_TIMEOUT) {
    const token = this.getToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(this.baseUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
        signal: controller.signal
      });
      if (response.status === 401) {
        throw new Error('MCP 鉴权失败（401），请重新在客户端开启本机 MCP 服务以刷新令牌');
      }
      if (response.status === 403) {
        throw new Error('MCP 拒绝请求（403），仅允许本机调用');
      }
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`MCP 请求失败（${response.status}）：${text.slice(0, 200)}`);
      }
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`MCP 返回的不是 JSON：${text.slice(0, 200)}`);
      }
      if (payload.error) {
        throw new Error(`MCP 错误 ${payload.error.code || ''}：${payload.error.message || '未知错误'}`);
      }
      this.lastOkAt = Date.now();
      this.lastError = null;
      return payload.result;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 调用一个工具，返回解析后的业务对象。 */
  async callTool(name, args = {}, timeout) {
    const result = await this.rpc('tools/call', { name, arguments: args }, timeout);
    const block = result && Array.isArray(result.content) ? result.content[0] : null;
    const text = block && typeof block.text === 'string' ? block.text : '';
    if (result && result.isError) {
      throw new Error(text || `工具 ${name} 执行失败`);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /** 连通性探测（不需要客户端 UI 参与）。 */
  async ping() {
    try {
      await this.rpc('ping', {}, 5000);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async listTools() {
    const result = await this.rpc('tools/list', {}, 8000);
    return (result && result.tools) || [];
  }

  /** 会话列表（自动翻页）。 */
  async listConversations({ pageSize = 50, maxPages = 40 } = {}) {
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const data = await this.callTool('get_conversation_list', { page, pageSize });
      const list = extractList(data);
      all.push(...list);
      if (list.length < pageSize) break;
    }
    return all;
  }

  /** 历史消息一页。 */
  async history({ conversationType, targetId, timestamp = 0, count = 50, before = true }) {
    const data = await this.callTool(
      'get_history_messages',
      { conversationType, targetId, timestamp, count, before },
      30000
    );
    return normalizePage(data);
  }

  /** 批量资料。 */
  async profiles(items) {
    if (!items.length) return [];
    const data = await this.callTool('get_profile', { items }, 30000);
    return extractList(data);
  }

  /** 发送消息（需客户端已打发送补丁；未打补丁时返回明确错误）。 */
  async sendMessage(payload) {
    return this.callTool('send_message', payload, 30000);
  }
}

/** 从各种可能的包裹形态里取出数组。 */
export function extractList(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  for (const key of ['list', 'items', 'data', 'conversations', 'messages', 'result']) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

/** 把历史消息响应统一成 { list, hasMore }。 */
export function normalizePage(data) {
  if (!data) return { list: [], hasMore: false };
  if (Array.isArray(data)) return { list: data, hasMore: data.length >= 50 };
  const list = extractList(data);
  const hasMore = Boolean(data.hasMore ?? data.has_more ?? data.more ?? list.length >= 50);
  return { list, hasMore };
}
