/**
 * 发送模板与安全判定（需求文档 6.7 / 11）。
 *
 * 自动发送只允许命中固定模板，模型只负责「选择哪个模板」，
 * 正文绝不使用模型自由生成的内容。
 */

const EXTERNAL_NAME_PATTERN = /客户|业主|招标人|投标人|外部|甲方|监管/;

/** 会话名是否暗示外部人员。 */
export function isExternalConversation(title) {
  return EXTERNAL_NAME_PATTERN.test(String(title || ''));
}

/** 是否是系统账号/机器人/群通知。 */
export function isSystemAccount(targetId, title) {
  const id = String(targetId || '').toLowerCase();
  if (!id || id === 'system' || id === 'admin') return true;
  return /机器人|助手|系统|通知|群助手|公告/.test(String(title || ''));
}

/**
 * 判断能否自动发送（全部条件必须满足）。
 * @param {object} input
 * @param {{conversationType: number, targetId: string, title: string}} input.conversation
 * @param {{id: string, text: string}} input.template 选中的模板
 * @param {object} input.config 插件配置
 * @param {string[]} input.sensitiveWords
 * @param {{autoSentToday: number, lastAutoSentAt: number, myUserId: string}} input.state
 */
export function decideAutoSend({ conversation, template, config, sensitiveWords, state, text }) {
  const reasons = [];
  if (!config.autoFollowup) reasons.push('自动跟进已关闭');
  if (!template) reasons.push('未命中固定模板');

  if (conversation) {
    if (isExternalConversation(conversation.title)) reasons.push('会话名疑似外部客户，转人工');
    if (isSystemAccount(conversation.targetId, conversation.title)) reasons.push('目标是系统账号/机器人/通知，转人工');
    if (state && state.myUserId && String(conversation.targetId) === String(state.myUserId)) reasons.push('目标是自己');
  }

  const body = String(text || (template && template.text) || '');
  if (!body) reasons.push('正文为空');
  if (body.length > 500) reasons.push('正文过长');
  for (const word of sensitiveWords || []) {
    if (word && body.includes(word)) {
      reasons.push(`正文含敏感词「${word}」，转人工`);
      break;
    }
  }

  const dailyLimit = Number(config.autoFollowupDailyLimit || 3);
  if (state && Number(state.autoSentToday || 0) >= dailyLimit) reasons.push('今日自动消息已达上限');
  const cooldown = Number(config.autoFollowupCooldownMin || 30) * 60 * 1000;
  if (state && state.lastAutoSentAt && Date.now() - Number(state.lastAutoSentAt) < cooldown) {
    reasons.push('同会话冷却期内已自动发送过');
  }

  return { allowed: reasons.length === 0, reasons };
}

/**
 * 从问题文本里选出最合适的模板（模型不可用时的确定性兜底）。
 * @returns {null | {id: string, name: string, text: string, score: number}}
 */
export function pickTemplate(templates, text) {
  const haystack = String(text || '');
  if (!haystack) return null;
  let best = null;
  for (const template of templates || []) {
    let score = 0;
    for (const token of template.match || []) {
      if (token && haystack.includes(token)) score += 1;
    }
    if (score > 0 && (!best || score > best.score)) best = { ...template, score };
  }
  return best;
}

/** 拼装最终发送正文（强制 AI 标注）。 */
export function composeBody(text, { markAi = true } = {}) {
  const body = String(text || '').trim();
  if (!markAi) return body;
  const suffix = '\n\n—— 本消息由 AI 助手代发';
  return body.includes('本消息由 AI 助手代发') ? body : `${body}${suffix}`;
}
