/**
 * 客户端 MCP 补丁内容（M1）。
 *
 * 每条改动由「锚点 find + 插入位置」描述：before 表示插在锚点之前，
 * after 表示插在锚点之后。锚点缺失即中止，绝不静默写入。
 * 锚点统一用 \n 书写，apply 时会先把源码换行规范化。
 */

export const TOOL_DEFINITION = `        {
            name: 'send_message',
            description: '向指定会话发送一条文本消息。发送白名单（设置项 mcpSendAllowlist）为空时不限制，配置后只允许白名单内会话；正文末尾会自动追加 AI 标注。仅在用户明确要求回复某个会话时使用。',
            inputSchema: {
                type: 'object',
                properties: {
                    conversationType: { type: 'number', description: '1=私聊，3=群聊' },
                    targetId: { type: 'string', description: '私聊为对方 userId，群聊为群 ID' },
                    text: { type: 'string', description: '正文，1-2000 字' },
                    markAi: { type: 'boolean', description: '是否追加 AI 标注，默认 true', default: true },
                    idempotencyKey: { type: 'string', description: '幂等键，重复调用返回首次结果' },
                },
                required: ['conversationType', 'targetId', 'text'],
            },
        },
`;

export const EXECUTE_CASE = `        case 'send_message':
            return executeSendMessage(args);
`;

export const REPLY_CHANNEL = `        'mcp:send-message-reply',
`;

export const EXECUTE_FUNCTION = `/**
 * 执行发送消息
 * 走 v2 兼容层 RongIMLib.RongIMClient.getInstance().sendMessage，
 * 不走业务层 RongIM.dataModel.Message.send（会触发好友校验并返回 lib-35005）。
 */
async function executeSendMessage(args) {
    const { conversationType, targetId, text, markAi, idempotencyKey } = args || {};
    if (!conversationType || !targetId) {
        throw new Error('conversationType 和 targetId 为必填参数');
    }
    const body = String(text || '').trim();
    if (!body) {
        throw new Error('text 不能为空');
    }
    if (body.length > 2000) {
        throw new Error('text 超过 2000 字');
    }
    // 发送白名单：mcpSendAllowlist 为空时不限制，配置后严格匹配
    const { isSendAllowed } = require('./mcp-allowlist');
    if (typeof isSendAllowed === 'function' && !isSendAllowed(conversationType, targetId)) {
        throw new Error('TARGET_NOT_ALLOWED: 目标会话不在 mcpSendAllowlist 内');
    }
    writeLog(INFO, \`发送消息：conversationType=\${conversationType}, targetId=\${targetId}, len=\${body.length}\`);
    return ipcCall('mcp:send-message', {
        conversationType: Number(conversationType),
        targetId: String(targetId),
        text: body,
        markAi: markAi !== false,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : '',
    }, 30000);
}

`;

export const EXPORT_FUNCTION = `    executeSendMessage,
`;

// ---------------- render 侧 ----------------

export const RENDER_HANDLER = `    // 监听发送消息请求
    ipcRenderer.on('mcp:send-message', (event, params) => {
        sendMessageFromSDK(params)
            .then((data) => reply('mcp:send-message', data, params))
            .catch((err) => replyError('mcp:send-message', err, params));
    });
`;

export const RENDER_FUNCTION = `/**
 * 发送文本消息（v2 兼容层）
 * window.RongIMLib.RongIMClient.getInstance().sendMessage(type, targetId, message, { onSuccess, onError })
 */
const sendIdempotency = new Map();

function sendMessageFromSDK(params) {
    const { conversationType, targetId, text, markAi, idempotencyKey } = params || {};
    return new Promise((resolve, reject) => {
        const key = idempotencyKey ? String(idempotencyKey) : '';
        if (key && sendIdempotency.has(key)) {
            resolve(sendIdempotency.get(key));
            return;
        }
        const lib = window.RongIMLib;
        const factory = lib && lib.RongIMClient && lib.RongIMClient.getInstance;
        const client = typeof factory === 'function' ? factory() : null;
        if (!client || typeof client.sendMessage !== 'function') {
            reject(new Error('NOT_LOGGED_IN: 客户端未登录或页面未就绪'));
            return;
        }
        let connected = true;
        try {
            if (typeof client.getConnectionState === 'function') {
                const state = client.getConnectionState();
                connected = state === 1 || state === 3 || state === 4 || state === true;
            }
        } catch (e) {
            connected = true;
        }
        if (!connected) {
            reject(new Error('NOT_LOGGED_IN: 连接已断开'));
            return;
        }
        let body = String(text || '').trim();
        if (markAi !== false && body.indexOf('本消息由 AI 助手代发') === -1) {
            body = body + '\\n\\n—— 本消息由 AI 助手代发';
        }
        let message;
        try {
            message = new lib.TextMessage({ content: body });
        } catch (e) {
            reject(new Error('SEND_FAILED: 构造消息失败 ' + (e && e.message ? e.message : e)));
            return;
        }
        const finish = (payload) => {
            if (key) {
                sendIdempotency.set(key, payload);
                if (sendIdempotency.size > 200) {
                    const first = sendIdempotency.keys().next().value;
                    sendIdempotency.delete(first);
                }
            }
            resolve(payload);
        };
        try {
            client.sendMessage(Number(conversationType), String(targetId), message, {
                onSuccess: (messageId) => {
                    const now = Date.now();
                    const date = new Date(now);
                    const pad = (n) => String(n).padStart(2, '0');
                    finish({
                        ok: true,
                        messageUId: (message && (message.messageUId || message.uId)) || '',
                        messageId: Number(messageId) || 0,
                        sentTime: now,
                        sentTimeReadable: date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()),
                        status: 30,
                    });
                },
                onError: (errorCode) => {
                    reject(new Error('SEND_FAILED: lib-' + errorCode));
                },
            });
        } catch (e) {
            reject(new Error('SEND_FAILED: ' + (e && e.message ? e.message : e)));
        }
    });
}

`;

export const RENDER_EXPORT = `    sendMessageFromSDK,
`;

// ---------------- allowlist 侧 ----------------

export const ALLOWLIST_FUNCTION = `
/**
 * 发送白名单（与 Origin 白名单分离）。
 * 配置项 mcpSendAllowlist：逗号/分号/换行分隔，每项形如 '1_<userId>' 或 '3_<groupId>'。
 * 留空表示不限制（仍受 Bearer 鉴权与仅本机监听保护）。
 */
function getSendAllowlist() {
    return parseList(AppConfig.readSettings('mcpSendAllowlist'));
}

function isSendAllowed(conversationType, targetId) {
    const list = getSendAllowlist();
    if (!list.length) return true;
    return list.includes(\`\${Number(conversationType)}_\${String(targetId)}\`.toLowerCase());
}
`;

export const ALLOWLIST_EXPORT = `    getSendAllowlist,
    isSendAllowed,
`;

const CONTACT_REPLY_BLOCK = `    ipcRenderer.on('mcp:search-contacts', (event, params) => {
        searchContactsFromSDK(params)
            .then((data) => reply('mcp:search-contacts', data, params))
            .catch((err) => replyError('mcp:search-contacts', err, params));
    });`;

/** 每个补丁文件的目标路径与改动清单。 */
export const PATCHES = [
  {
    file: '/src/modules/mcp/mcp-tools.js',
    applied: (text) => text.includes("name: 'send_message'") && text.includes('mcp:send-message'),
    upgraded: (text) => text.includes('isSendAllowed(conversationType, targetId)'),
    edits: [
      { name: '工具定义', find: '    ];\n}\n\n/**\n * 执行 MCP 工具', before: TOOL_DEFINITION },
      { name: '执行分支', find: "        case 'search_contacts':\n            return executeSearchContacts(args);\n", after: EXECUTE_CASE },
      { name: 'IPC 回复通道', find: "        'mcp:search-contacts-reply',\n", after: REPLY_CHANNEL },
      { name: '发送函数', find: '/**\n * 执行搜索联系人/群组\n */', before: EXECUTE_FUNCTION },
      { name: '导出', find: '    initIpcReplyListener,\n', after: EXPORT_FUNCTION }
    ]
  },
  {
    file: '/src/modules/mcp/mcp.render.js',
    applied: (text) => text.includes('mcp:send-message') && text.includes('sendMessageFromSDK'),
    upgraded: (text) => text.includes("indexOf('本消息由 AI 助手代发') === -1"),
    edits: [
      { name: 'IPC 监听', find: CONTACT_REPLY_BLOCK, after: `\n${RENDER_HANDLER}` },
      { name: '发送实现', find: 'function getProfileFromSDK(params) {', before: RENDER_FUNCTION },
      { name: '导出', find: '    getHistoryMessagesFromSDK,\n', after: RENDER_EXPORT }
    ]
  },
  {
    file: '/src/modules/mcp/mcp-allowlist.js',
    applied: (text) => text.includes('isSendAllowed'),
    edits: [
      { name: '发送白名单', find: 'module.exports = {', before: ALLOWLIST_FUNCTION },
      { name: '导出', find: '    isOriginAllowed,\n', after: ALLOWLIST_EXPORT }
    ]
  }
];

/** 在文本上应用一条改动。 */
export function applyEdit(text, edit) {
  const index = text.indexOf(edit.find);
  if (index === -1) return { ok: false };
  const head = text.slice(0, index);
  const tail = text.slice(index + edit.find.length);
  const next = `${head}${edit.before || ''}${edit.find}${edit.after || ''}${tail}`;
  return { ok: true, text: next };
}
