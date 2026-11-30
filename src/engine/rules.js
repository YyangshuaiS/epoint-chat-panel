/**
 * 待办规则粗筛（需求文档 6.4）。
 *
 * R1 私聊未读 / R2 群聊@我 / R3 已读未回 / R4 求助关键词 / R5 噪声排除。
 * 粗筛只产出候选，是否成为待办由 LLM 精炼与抑制表决定。
 */

const HELP_KEYWORDS = [
  '报错', '异常', '帮忙看', '帮忙', '看下', '看一下', '是不是', '能不能', '需求', '故障',
  '超时', '接口', '500', '急', '问题', '不对', '失败', '解决', '支持', '怎么弄', '怎么弄'
];

const NOISE_PATTERNS = [
  /^\[群通知\]/, /^\[群公告\]/, /^\[通知\]/, /^\[撤回/, /^\[语音/, /^\[表情\]$/, /^\[名片\]/,
  /^\[合并转发\]/, /^\[文件\]/, /^\[图片\]$/, /^\[视频/
];

const SYSTEM_SENDERS = new Set(['', 'system', 'admin', 'filehelper', 'file_transfer_helper']);

/** 合并转发/文件助手等会话直接排除。 */
const NOISE_TITLES = ['文件传输助手', '系统通知', '群助手'];

export function isNoiseMessage(text, messageType) {
  if (messageType && /Notify|Notification|Recall|Video/.test(messageType)) return true;
  const value = String(text || '').trim();
  if (!value) return true;
  if (value.length <= 2) return true;
  return NOISE_PATTERNS.some((pattern) => pattern.test(value));
}

export function isNoiseConversation(title) {
  const value = String(title || '');
  return NOISE_TITLES.some((item) => value.includes(item));
}

function containsHelpKeyword(text) {
  const value = String(text || '');
  return HELP_KEYWORDS.some((keyword) => value.includes(keyword));
}

/**
 * 对一个会话的消息序列做粗筛。
 * @param {object} input
 * @param {{id: string, title: string, conversationType: number, unread: number}} input.conversation
 * @param {Array<{uid: string, text: string, senderId: string, senderName: string, direction: number, type: string, sentTime: number}>} input.messages 时间倒序或正序均可，函数内自行排序
 * @param {{myUserId: string, now?: number, selfNames?: string[]}} input.context
 * @returns {null | {rule: string, reason: string, lastMessage: object, messages: object[]}}
 */
export function screenConversation({ conversation, messages, context }) {
  if (!conversation) return null;
  if (isNoiseConversation(conversation.title)) return null;

  const sorted = [...messages].sort((a, b) => a.sentTime - b.sentTime);
  const usable = sorted.filter((message) => !isNoiseMessage(message.text, message.type));
  if (!usable.length) return null;

  const last = usable[usable.length - 1];
  const now = context.now || Date.now();
  const myUserId = context.myUserId || '';
  const fromOther = last.direction !== 1 && (!myUserId || last.senderId !== myUserId);
  const gapMin = (now - Number(last.sentTime || 0)) / 60000;

  // 我回复过就不算未回
  const repliedAfter = sorted.some(
    (message) => message.direction === 1 && Number(message.sentTime) > Number(last.sentTime)
  );

  // R2 群聊 @我
  if (conversation.conversationType === 3 && fromOther) {
    const selfNames = context.selfNames && context.selfNames.length ? context.selfNames : [];
    const mentioned = selfNames.some((name) => name && String(last.text || '').includes(`@${name}`));
    if (mentioned) {
      return { rule: 'R2', reason: '群聊里有人 @我', lastMessage: last, messages: tail(usable, 12) };
    }
  }

  // R1 私聊未读
  if (conversation.conversationType === 1 && fromOther) {
    if (Number(conversation.unread || 0) > 0 && gapMin > 10) {
      return { rule: 'R1', reason: '私聊有未读消息', lastMessage: last, messages: tail(usable, 12) };
    }
    // R3 已读未回（未读数已清零，但最后一条仍是对方且我没回）
    if (Number(conversation.unread || 0) === 0 && !repliedAfter && gapMin > 30) {
      return { rule: 'R3', reason: '会话最后一条来自对方且我未回复', lastMessage: last, messages: tail(usable, 12) };
    }
  }

  // R4 求助关键词（群聊或私聊都可能）
  if (fromOther && containsHelpKeyword(last.text)) {
    return { rule: 'R4', reason: '最后一条消息含求助关键词', lastMessage: last, messages: tail(usable, 12) };
  }

  return null;
}

function tail(list, count) {
  return list.slice(Math.max(0, list.length - count));
}

/** 是否属于系统账号/机器人。 */
export function isSystemSender(senderId, senderName) {
  const id = String(senderId || '').toLowerCase();
  if (SYSTEM_SENDERS.has(id)) return true;
  const name = String(senderName || '');
  return /机器人|助手|系统|通知|客服/.test(name) && name.length <= 12;
}

/** 忽略判定（需求 6.5）：四档粒度 + 有效期。 */
export function matchSuppression(suppressions, { conversationId, title, text, senderId }, now = Date.now()) {
  for (const item of suppressions || []) {
    if (item.expires_at && Number(item.expires_at) < now) continue;
    const scope = String(item.scope || '');
    const value = String(item.scope_value || '');
    if (scope === 'conversation' && value === conversationId) return item;
    if (scope === 'sender' && value && value === String(senderId || '')) return item;
    if (scope === 'topic') {
      const keywords = String(item.keywords || '')
        .split(/[,，;；\s]+/)
        .filter(Boolean);
      if (keywords.some((keyword) => String(text || '').includes(keyword))) return item;
    }
    if (scope === 'todo' && value && value === conversationId) return item;
  }
  return null;
}
