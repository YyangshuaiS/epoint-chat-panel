/**
 * 消息解析与渲染（需求文档第 7 章）。
 *
 * 目标：把 MCP 返回的原始消息统一成 { uid, convId, senderId, direction,
 * type, raw, text, sentTime, sentTimeReadable } 供落库与展示。
 */

/** 从字段里安全取字符串。 */
function str(value) {
  return value === null || value === undefined ? '' : String(value);
}

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

/** 字节数格式化。 */
export function formatSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num < 1024) return `${num}B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)}KB`;
  return `${(num / 1024 / 1024).toFixed(1)}MB`;
}

/** 去掉 Markdown 标记的粗加工，仅用于展示摘要。 */
export function stripMarkdown(text) {
  return str(text)
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, ''))
    .replace(/[*_~`>#]/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * 按 messageType 渲染为可读文本（需求文档 7.3）。
 * 未识别的类型保留原样摘要，绝不丢消息。
 */
export function renderContent(messageType, content) {
  const c = content && typeof content === 'object' ? content : {};
  const type = str(messageType);
  switch (type) {
    case 'TextMessage':
      return str(pick(c, 'content', 'text'));
    case 'Markdown':
      return stripMarkdown(pick(c, 'content', 'text'));
    case 'ImageMessage': {
      const uri = str(pick(c, 'imageUri', 'remoteUrl', 'localPath'));
      return uri ? `[图片](${uri})` : '[图片]';
    }
    case 'FileMessage': {
      const name = str(pick(c, 'name', 'fileName')) || '文件';
      const size = formatSize(pick(c, 'size', 'fileSize'));
      const url = str(pick(c, 'fileUrl', 'remoteUrl'));
      return `[文件] ${name}${size ? ` (${size})` : ''}${url ? ` <${url}>` : ''}`;
    }
    case 'LocalFileMessage': {
      const name = str(pick(c, 'name', 'fileName')) || '本地文件';
      const size = formatSize(pick(c, 'size', 'fileSize'));
      return `[本地文件] ${name}${size ? ` (${size})` : ''}`;
    }
    case 'ReferenceMessage': {
      const referUser = c.referUser && (c.referUser.name || c.referUser.id) ? c.referUser.name || c.referUser.id : '';
      const summary = str(pick(c, 'referSummary', 'referContent'));
      const text = str(pick(c, 'text', 'content'));
      const head = referUser ? `[引用 ${referUser}${summary ? `: ${summary.slice(0, 40)}` : ''}]` : '[引用]';
      return `${head} ${text}`.trim();
    }
    case 'RecallCommandMessage':
      return '[撤回了一条消息]';
    case 'EmojiMessage':
      return '[表情]';
    case 'HQVoiceMessage': {
      const duration = Number(pick(c, 'duration', 'length') || 0);
      return `[语音${duration ? ` ${Math.round(duration)} 秒` : ''}]`;
    }
    case 'SightMessage': {
      const duration = Number(pick(c, 'duration') || 0);
      const url = str(pick(c, 'sightUrl', 'remoteUrl'));
      return `[视频${duration ? ` ${Math.round(duration)} 秒` : ''}]${url ? `(${url})` : ''}`;
    }
    case 'CardMessage':
      return `[名片] ${str(pick(c, 'name', 'userName'))}`.trim();
    case 'RCCombineMessage': {
      const names = Array.isArray(c.nameList) ? c.nameList.join('、') : '';
      const count = Array.isArray(c.summaryList) ? c.summaryList.length : 0;
      return `[合并转发]${names ? ` 来自 ${names}` : ''}${count ? `，共 ${count} 条` : ''}`;
    }
    case 'GroupNotifyMessage': {
      const action = str(pick(c, 'action', 'type'));
      const operator = c.operatorUser && (c.operatorUser.name || c.operatorUser.id);
      const target = c.targetGroup && (c.targetGroup.name || c.targetGroup.id);
      return `[群通知]${action ? ` ${action}` : ''}${target ? ` ${target}` : ''}${operator ? `（操作人：${operator}）` : ''}`;
    }
    case 'GroupMemChangedNotifyMessage': {
      const users = Array.isArray(c.targetUsers)
        ? c.targetUsers.map((u) => (u && (u.name || u.id)) || '').filter(Boolean).join('、')
        : '';
      const actionMap = { 1: '加入群聊', 2: '退出群聊', 3: '被移出群聊' };
      const action = actionMap[Number(pick(c, 'action'))] || '成员变更';
      const operator = c.operatorUser && (c.operatorUser.name || c.operatorUser.id);
      return `[群通知] ${users ? `${users} ` : ''}${action}${operator ? `（操作人：${operator}）` : ''}`;
    }
    case 'GroupNoticeNotifyMessage':
      return `[群公告] ${str(pick(c, 'content', 'message'))}`.trim();
    case 'InformationNotificationMessage':
      return `[通知] ${str(pick(c, 'message', 'content'))}`.trim();
    case 'VideoSummaryMessage':
      return '[音视频通话]';
    default: {
      const readable = str(pick(c, 'content', 'text', 'message', 'name', 'title'));
      return readable ? `[${type || '未知类型'}] ${readable.slice(0, 200)}` : `[${type || '未知类型'}]`;
    }
  }
}

/**
 * 从原始消息里读结构化 @ 信息。
 *
 * 融云的服务端消息会在 content 上带 mentionedInfo（type=1 表示 @所有人），
 * 部分版本把 @ 名单放在消息根节点或 mentionedInfo.userIdList 里；
 * 显示名匹配只能作为兜底，不能当唯一依据。
 */
export function mentionedOf(raw, content) {
  const sources = [content, raw, raw && raw.mentionInfo, raw && raw.mentioned];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const info = source.mentionedInfo || source.mentionInfo || source;
    if (!info || typeof info !== 'object') continue;
    const rawList = info.userIdList || info.userIds || info.userId || info.users || [];
    const list = (Array.isArray(rawList) ? rawList : [rawList])
      .map((item) => (typeof item === 'string' ? item : item && (item.id || item.userId || item.user_id)))
      .filter(Boolean)
      .map((item) => String(item));
    const all = Number(info.type) === 1 || info.all === true || info.allMembers === true;
    if (list.length || all) return { userIds: list, all };
  }
  return { userIds: [], all: false };
}

/** 引用消息里被引用的人（判断「回复的是不是我」）。 */
export function referUserOf(content) {
  if (!content || typeof content !== 'object') return '';
  const user = content.referUser || content.referencedUser || content.refer;
  if (!user) return '';
  if (typeof user === 'string') return user;
  return String(user.id || user.userId || user.user_id || '');
}

/** 会话 id 规则：'<type>_<targetId>'。 */
export function conversationIdOf(conversationType, targetId) {
  return `${Number(conversationType) || 1}_${str(targetId)}`;
}

/**
 * 归一化一条消息。
 * @returns null 表示无法识别的脏数据，调用方应跳过。
 */
export function normalizeMessage(raw, fallbackConv = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const uid = str(pick(raw, 'messageUId', 'messageUid', 'uid'));
  if (!uid) return null;
  const conversationType = Number(pick(raw, 'conversationType') ?? fallbackConv.conversationType ?? 1);
  const targetId = str(pick(raw, 'targetId') ?? fallbackConv.targetId ?? '');
  const conversationId = conversationIdOf(conversationType, targetId);
  const messageType = str(pick(raw, 'messageType', 'type')) || 'Unknown';
  const content = pick(raw, 'content');
  const text = renderContent(messageType, content);
  const direction = Number(pick(raw, 'messageDirection', 'direction') ?? 0) || 0;
  const sentTime = Number(pick(raw, 'sentTime', 'timestamp') || 0);
  const mentioned = mentionedOf(raw, content);
  return {
    uid,
    messageId: Number(pick(raw, 'messageId') || 0),
    conversationId,
    conversationType,
    targetId,
    senderId: str(pick(raw, 'senderUserId', 'senderId')),
    direction,
    type: messageType,
    text,
    sentTime,
    sentTimeReadable: str(pick(raw, 'sentTimeReadable')),
    mentioned,
    referUserId: referUserOf(content),
    raw
  };
}

/** 是否噪声消息（系统通知/群通知等，不参与待办候选，但保留在时间线）。 */
export function isNoiseType(messageType) {
  const noisy = new Set([
    'GroupNotifyMessage',
    'GroupMemChangedNotifyMessage',
    'GroupNoticeNotifyMessage',
    'InformationNotificationMessage',
    'RecallCommandMessage',
    'VideoSummaryMessage'
  ]);
  return noisy.has(str(messageType));
}
