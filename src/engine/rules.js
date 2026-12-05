/**
 * 事项生成的规则层（重设计 2026-12-01 第 5 章）。
 *
 * 规则只做三件事，都不再单独决定"建卡"：
 *   1. 噪声排除：系统通知、群公告、机器人、纯表情；
 *   2. 责任分级：直接找我 / 可能相关 / 仅讨论 / 噪声；
 *   3. 去向路由：主队列、关注摘要、丢弃（含免打扰矩阵与历史时效）。
 *
 * 关键词（报错 / 需求 / 接口 / 500 / 急）只用于找候选，
 * 必须同时存在请求、疑问、指派或待响应上下文才算责任信号。
 */

export const RESPONSIBILITY = {
  direct: 'direct',
  possible: 'possible',
  discussion: 'discussion',
  noise: 'noise'
};

export const RESPONSIBILITY_LABEL = {
  direct: '直接找我',
  possible: '可能相关',
  discussion: '仅讨论',
  noise: '噪声'
};

const HELP_KEYWORDS = [
  '报错', '异常', '帮忙看', '帮忙', '看下', '看一下', '是不是', '能不能', '需求', '故障',
  '超时', '接口', '500', '急', '问题', '不对', '失败', '解决', '支持', '怎么弄'
];

/** 请求 / 疑问 / 指派上下文——没有这些就只是讨论。 */
const REQUEST_PATTERNS = [
  /[?？]/, /吗[\s，。]?$/, /呢[\s，。]?$/, /是否/, /能不能/, /能否/, /可不可以/, /怎么(弄|办|处理|回事)/,
  /如何/, /为什么/, /麻烦/, /请(帮|问|看|确认|发|给)/, /帮忙/, /帮看/, /看一下/, /看下/, /确认一下/,
  /发一?下/, /给一?下/, /有没有/, /需要你/, /由你/, /你(来|去|帮)/, /求(助|教)/, /赶紧/, /尽快/, /急[!！]?/
];

/**
 * 同一事项的补充分信号：补充截图、报错原文、复现步骤、页面地址。
 * 命中且同会话已有活跃事项时，交给模型判断 merge，而不是当闲聊丢掉。
 */
const SUPPLEMENT_PATTERNS = [
  /报错/, /错误/, /异常/, /截图/, /日志/, /堆栈/, /补充/, /复现/, /步骤/, /页面地址/,
  /还是/, /仍然/, /同样/, /又出现/, /一样的/, /试了/, /试试/, /也不行/, /完整报错/, /附件/
];

/** 指派给我的措辞（群聊里没 @ 也可能是明确交给我）。 */
const ASSIGN_PATTERNS = [/由你(负责|处理|看|跟进)/, /你来(处理|看|跟进|弄)/, /交给你/, /麻烦你/, /请你/];

/**
 * 解决确认信号（2026-12-03 设计文档第 9.2 节）。
 *
 * 对方的确认往往很短（"好了""解决了，谢谢"），普通群里不 @我 时会被路由判为
 * 无需处理，模型根本看不到——这是"事项已解决却仍积压"的根因。
 * 命中且同会话有活跃事项时，强制送模型做 merge/resolved 判定。
 */
const RESOLUTION_PATTERNS = [
  /好了[!！。~～s]*$/, /^好了/, /解决了/, /解决啦/, /可以了/, /没问题了/, /没问题啦/,
  /搞定了/, /搞定啦/, /已(?:处理|修复|解决)/, /已(?:经)?好了/, /正常了/, /恢复了/,
  /能用了/, /能用了/, /不报错了/, /没有?问题了/, /谢谢(?:啦|了)?[!！。~～s]*$/,
  /^(?:ok|okay|收到了|好的)[!！。~～s]*$/i
];

/** 否定表达：出现这些就不是"已解决"，避免"还是不行""没解决"被误判。 */
const RESOLUTION_NEGATIVE_PATTERNS = [
  /还没(?:好|解决|行)/, /没(?:有)?解决/, /还是不行/, /还是(?:有|报)错/, /仍然(?:不行|报错)/,
  /依然(?:不行|报错)/, /依然存在/, /仍然存在/, /又出现/, /也不行/, /没用/, /不好使/, /不生效/,
  /解决不了/, /没修好/, /没处理好/
];

/**
 * 是否是"问题已解决"的确认信号。
 *
 * 只认"整段就是一句确认"的短消息：确认语后面若还跟着新的问题/诉求
 * （"好了，另外我想问下…"）说明对话在继续，不能当收尾信号。
 * 纯图片/文件消息返回 false（看不出语义）。
 */
export function isResolutionSignal(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 40) return false;
  if (RESOLUTION_NEGATIVE_PATTERNS.some((pattern) => pattern.test(value))) return false;
  if (!RESOLUTION_PATTERNS.some((pattern) => pattern.test(value))) return false;
  // 确认语之外还夹带新诉求（疑问/请求/指派）就不是收尾
  if (/[?？]/.test(value)) return false;
  if (hasRequestContext(value)) return false;
  return true;
}

const NOISE_PATTERNS = [
  /^\[群通知\]/, /^\[群公告\]/, /^\[通知\]/, /^\[撤回/, /^\[语音/, /^\[表情\]$/, /^\[名片\]/,
  /^\[合并转发\]/, /^\[文件\]/, /^\[图片\]$/, /^\[视频/
];

const SYSTEM_SENDERS = new Set(['', 'system', 'admin', 'filehelper', 'file_transfer_helper']);

/** 合并转发/文件助手等会话直接排除。 */
const NOISE_TITLES = ['文件传输助手', '系统通知', '群助手'];

const NOISE_TYPES = new Set([
  'GroupNotifyMessage',
  'GroupMemChangedNotifyMessage',
  'GroupNoticeNotifyMessage',
  'InformationNotificationMessage',
  'RecallCommandMessage',
  'VideoSummaryMessage'
]);

export function isNoiseMessage(text, messageType) {
  if (messageType && NOISE_TYPES.has(String(messageType))) return true;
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

/** 是否属于系统账号/机器人。 */
export function isSystemSender(senderId, senderName) {
  const id = String(senderId || '').toLowerCase();
  if (SYSTEM_SENDERS.has(id)) return true;
  const name = String(senderName || '');
  return /机器人|助手|系统|通知|客服/.test(name) && name.length <= 12;
}

export function hasHelpKeyword(text) {
  const value = String(text || '');
  return HELP_KEYWORDS.some((keyword) => value.includes(keyword));
}

export function hasRequestContext(text) {
  const value = String(text || '');
  if (!value) return false;
  return REQUEST_PATTERNS.some((pattern) => pattern.test(value));
}

export function looksLikeSupplement(text) {
  const value = String(text || '');
  if (!value) return false;
  return SUPPLEMENT_PATTERNS.some((pattern) => pattern.test(value));
}

export function hasAssignContext(text) {
  const value = String(text || '');
  return ASSIGN_PATTERNS.some((pattern) => pattern.test(value));
}

/** 结构化 @ 命中我（mentionedInfo 优先，显示名只做兜底）。 */
export function mentionsMe(message, { myUserId, selfNames } = {}) {
  const mentioned = message && message.mentioned;
  const ids = (mentioned && Array.isArray(mentioned.userIds)) ? mentioned.userIds : [];
  if (myUserId && ids.some((id) => String(id) === String(myUserId))) return true;
  const text = String((message && message.text) || '');
  // @所有人不等于直接找我：只作为弱信号，不在这里返回
  for (const name of selfNames || []) {
    if (name && text.includes('@' + name)) return true;
  }
  return false;
}

/** 在后继消息里找"别人已经接手/回应"的证据。 */
export function findResponseAfter(message, laterMessages) {
  const senderId = String((message && message.senderId) || '');
  const sentTime = Number((message && message.sentTime) || 0);
  for (const later of laterMessages || []) {
    if (Number(later.sentTime) <= sentTime) continue;
    if (Number(later.direction) === 1) continue;
    if (String(later.senderId || '') === senderId) continue;
    return later;
  }
  return null;
}

/**
 * 责任分级。
 * @param {object} input
 * @param {object} input.message 归一化消息（含 mentioned / referUserId）
 * @param {object} input.conversation 会话行
 * @param {object} input.context { myUserId, selfNames, project, laterMessages, now }
 * @returns {{level: string, reason: string, quiet: boolean, unresponded: boolean, respondedBy: string}}
 */
export function classifyMessage({ message, conversation, context = {} }) {
  const conv = conversation || {};
  // 兼容数据库行（snake_case）与面板对象（camelCase）
  const convType = conv.conversationType !== undefined ? conv.conversationType : conv.conversation_type;
  const notify = conv.notificationStatus !== undefined ? conv.notificationStatus : conv.notification_status;
  const now = Number(context.now || Date.now());
  const type = Number(convType) || 1;
  const quiet = Number(notify || 0) !== 0;

  if (!message) return { level: RESPONSIBILITY.noise, reason: '没有消息', quiet, unresponded: false, respondedBy: '' };
  if (Number(message.direction) === 1) {
    return { level: RESPONSIBILITY.noise, reason: '我自己发的消息', quiet, unresponded: false, respondedBy: '' };
  }
  if (isNoiseConversation(conv.title)) {
    return { level: RESPONSIBILITY.noise, reason: '文件助手/系统会话', quiet, unresponded: false, respondedBy: '' };
  }
  if (isSystemSender(message.senderId, message.senderName)) {
    return { level: RESPONSIBILITY.noise, reason: '系统账号或机器人', quiet, unresponded: false, respondedBy: '' };
  }
  if (isNoiseMessage(message.text, message.type)) {
    return { level: RESPONSIBILITY.noise, reason: '系统通知/表情/空消息', quiet, unresponded: false, respondedBy: '' };
  }

  const later = context.laterMessages || [];
  const responded = findResponseAfter(message, later);
  const unresponded = !responded;
  const respondedBy = responded ? String(responded.senderName || '') : '';
  const text = String(message.text || '');

  // 1) 群聊 @我 —— 结构化字段优先
  if (type === 3 && mentionsMe(message, context)) {
    return { level: RESPONSIBILITY.direct, reason: '群里 @我', quiet, unresponded, respondedBy };
  }
  // 2) 群里回复的是我的消息
  if (type === 3 && context.myUserId && String(message.referUserId || '') === String(context.myUserId)) {
    return { level: RESPONSIBILITY.direct, reason: '回复了我的消息', quiet, unresponded, respondedBy };
  }
  // 3) 明确指派给我
  if (type === 3 && hasAssignContext(text)) {
    return { level: RESPONSIBILITY.direct, reason: '明确指派给我', quiet, unresponded, respondedBy };
  }
  // 4) 私聊：按私聊规则，最终是否入队由时序决定
  if (type === 1) {
    if (!hasRequestContext(text) && !hasHelpKeyword(text)) {
      return { level: RESPONSIBILITY.discussion, reason: '私聊里的寒暄或闲聊', quiet, unresponded, respondedBy };
    }
    return { level: RESPONSIBILITY.direct, reason: '私聊里对方提出请求', quiet, unresponded, respondedBy };
  }
  // 5) 群聊弱信号：必须同时有请求上下文 + 我的项目 / 故障词
  if (hasRequestContext(text)) {
    if (context.project) {
      return { level: RESPONSIBILITY.possible, reason: '我负责项目里的请求', quiet, unresponded, respondedBy };
    }
    if (hasHelpKeyword(text)) {
      return { level: RESPONSIBILITY.possible, reason: '群里的求助，未指定我', quiet, unresponded, respondedBy };
    }
    return { level: RESPONSIBILITY.discussion, reason: '群里的普通提问', quiet, unresponded, respondedBy };
  }
  // 6) 只有关键词、没有请求上下文
  return { level: RESPONSIBILITY.discussion, reason: '只有关键词，没有请求上下文', quiet, unresponded, respondedBy };
}

/**
 * 去向路由（免打扰矩阵）。
 * @returns {{toQueue: boolean, toAttention: boolean, priority: string, reason: string}}
 */
export function routeOf({ level, quiet, unresponded, projectMatched, confidence }) {
  if (level === RESPONSIBILITY.direct) {
    return {
      toQueue: true,
      toAttention: false,
      priority: confidence !== undefined && Number(confidence) >= 0.75 ? 'high' : 'normal',
      reason: quiet ? '直接找我 · 免打扰群只降提醒' : '直接找我'
    };
  }
  if (level === RESPONSIBILITY.possible) {
    if (quiet) {
      return { toQueue: false, toAttention: true, priority: 'low', reason: '免打扰群的普通求助，只进关注摘要' };
    }
    if (unresponded && (projectMatched || Number(confidence || 0) >= 0.6)) {
      return { toQueue: true, toAttention: false, priority: 'low', reason: '我的项目、暂无人响应' };
    }
    return { toQueue: false, toAttention: true, priority: 'low', reason: '弱信号，等待更多上下文' };
  }
  if (level === RESPONSIBILITY.discussion) {
    return { toQueue: false, toAttention: true, priority: 'low', reason: '仅讨论，保留消息即可' };
  }
  return { toQueue: false, toAttention: false, priority: 'low', reason: '噪声' };
}

/** 私聊时序：未读静默 15 分钟、已读未回 30 分钟后才进入候选。 */
export function privateDelayPassed({ conversation, message, now, config }) {
  const gapMin = (Number(now || Date.now()) - Number((message && message.sentTime) || 0)) / 60000;
  const unread = Number((conversation && conversation.unread) || 0) > 0;
  const need = unread
    ? Number((config && config.privateUnreadDelayMin) || 15)
    : Number((config && config.privateReplyDelayMin) || 30);
  return { passed: gapMin >= need, gapMin: Math.round(gapMin), need };
}

/**
 * 历史时效闸门：首次回补与迟到消息按责任级别给不同回看窗口。
 * @returns {{stale: boolean, hours: number, ageHours: number}}
 */
export function historicalGate({ sentTime, level, now, config }) {
  const direct = level === RESPONSIBILITY.direct;
  const hours = direct
    ? Number((config && config.historyDirectHours) || 72)
    : Number((config && config.historyWeakHours) || 24);
  const ageHours = (Number(now || Date.now()) - Number(sentTime || 0)) / 3600000;
  return { stale: ageHours > hours, hours, ageHours: Math.round(ageHours) };
}

/** 忽略判定（需求 6.5）：四档粒度 + 有效期。 */
export function matchSuppression(suppressions, { conversationId, todoId, title, text, senderId }, now = Date.now()) {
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
    if (scope === 'todo' && value && value === String(todoId || '')) return item;
  }
  return null;
}
