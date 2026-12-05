/**
 * 人员 → 项目归属判定（2026-12-03）。
 *
 * 需求：项目可以配置对应人员；这个人员私聊、或包含这个人员的群聊里提的问题，
 * 默认就是该项目的问题。办理时据此直接检索对应项目的代码。
 *
 * 判定顺序（越靠前越可信）：
 *   1. 私聊：对方 userId / 会话标题（对方姓名）命中项目 members；
 *   2. 群聊：当前消息的发送者命中项目 members；
 *   3. 群聊：会话内出现过发言的人员命中项目 members（本地消息即"群里有这个人"的证据）；
 *   4. 都未命中时由上层退回文本匹配（matchProject）或模型判断。
 *
 * 群成员没有独立接口（客户端 MCP 只提供会话与历史消息），因此"包含该人员的群聊"
 * 用「该会话内出现过此人的消息」来证明；从未在该群发过言的人无法被识别。
 */
import { matchProject } from '../config.js';

const MEMBER_CACHE_TTL = 60 * 1000;
const MEMBER_QUERY_LIMIT = 4000;

/** 看起来像 userId 的字符串（纯字母数字下划线、带长度），用于展示与去重。 */
export function isUserIdLike(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/[\u4e00-\u9fa5]/.test(value)) return false;
  return /^[A-Za-z0-9_@.-]{6,}$/.test(value);
}

/** 把一个项目的 members 解释成统一结构：[{ userId, name, label, keys }]。 */
export function memberListOf(project) {
  const raw = project && Array.isArray(project.members) ? project.members : [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (!text) continue;
      const userId = isUserIdLike(text) ? text : '';
      out.push({ userId, name: userId ? '' : text, label: text, aliases: [], keys: [text] });
      continue;
    }
    if (entry && typeof entry === 'object') {
      const userId = String(entry.userId || entry.user_id || '').trim();
      const name = String(entry.name || entry.alias || '').trim();
      const aliases = Array.isArray(entry.aliases)
        ? entry.aliases.map((alias) => String(alias).trim()).filter(Boolean)
        : [];
      const keys = unique([userId, name, ...aliases].filter(Boolean));
      if (!keys.length) continue;
      out.push({ userId, name: name || userId, label: name || userId, aliases, keys });
    }
  }
  return out;
}

/**
 * 建立 key → { project, member } 索引（key 统一小写，姓名与 userId 都可命中）。
 * 同一人员被配到多个项目时按项目顺序先配先得，冲突单独收集。
 */
export function buildMemberIndex(projects) {
  const byKey = new Map();
  const conflicts = [];
  for (const project of projects || []) {
    if (!project || !project.id) continue;
    for (const member of memberListOf(project)) {
      for (const key of member.keys) {
        const normalized = String(key).trim().toLowerCase();
        if (!normalized) continue;
        const found = byKey.get(normalized);
        if (!found) {
          byKey.set(normalized, { project, member });
          continue;
        }
        if (found.project.id !== project.id) {
          conflicts.push({ key: String(key), kept: found.project.id, ignored: project.id });
        }
      }
    }
  }
  return { byKey, conflicts };
}

/** 项目配置里所有成员（供设置页/诊断展示）。 */
export function memberIndexStats(projects) {
  const { byKey, conflicts } = buildMemberIndex(projects);
  return { members: byKey.size, conflicts };
}

/**
 * 会话里"出现过的人员"键：私聊是对方 userId 与标题，群聊是本地消息里的发送者。
 * @param {Map<string, {at: number, keys: string[]}>} [cache] 会话级短缓存，避免批量分析时重复扫消息
 */
export function conversationMemberKeys(store, conversation, cache) {
  if (!conversation) return [];
  const conversationId = String(conversation.id || '');
  const type = Number(conversation.conversation_type) || 1;
  if (type === 1) {
    return unique([String(conversation.target_id || ''), String(conversation.title || '')]);
  }
  const now = Date.now();
  const cached = cache && cache.get(conversationId);
  if (cached && now - cached.at < MEMBER_CACHE_TTL) return cached.keys;
  let rows = [];
  try {
    rows = store.all(
      "SELECT DISTINCT sender_id AS senderId, sender_name AS senderName FROM messages WHERE conversation_id = ? AND direction <> 1 LIMIT ?",
      conversationId,
      MEMBER_QUERY_LIMIT
    );
  } catch {
    rows = [];
  }
  const keys = unique(
    rows.flatMap((row) => [String(row.senderId || ''), String(row.senderName || '')]).filter(Boolean)
  );
  if (cache) {
    cache.set(conversationId, { at: now, keys });
    if (cache.size > 500) {
      // 简单防膨胀：超限时清掉最早的一半
      const entries = [...cache.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [key] of entries.slice(0, 250)) cache.delete(key);
    }
  }
  return keys;
}

/**
 * 只按人员判定项目归属。
 * @returns {{project: object, member: object, memberLabel: string, source: 'member', detail: string} | null}
 */
export function resolveProjectByPeople({ projects, conversation, message, store, cache } = {}) {
  if (!conversation || !store) return null;
  const { byKey } = buildMemberIndex(projects);
  if (!byKey.size) return null;
  const lookup = (keys) => {
    for (const key of keys || []) {
      const normalized = String(key || '').trim().toLowerCase();
      if (!normalized) continue;
      const found = byKey.get(normalized);
      if (found) return found;
    }
    return null;
  };
  const hit = (keys, detail) => {
    const found = lookup(keys);
    if (!found) return null;
    return {
      project: found.project,
      member: found.member,
      memberLabel: found.member.label || found.member.name || found.member.userId || '',
      source: 'member',
      detail
    };
  };

  const type = Number(conversation.conversation_type) || 1;
  // 1) 私聊：对方优先
  if (type === 1) {
    return hit([conversation.target_id, conversation.title], '私聊对方');
  }
  // 2) 群聊：当前消息发送者最可信
  if (message) {
    const senderHit = hit([message.senderId, message.senderName], '群消息发送者');
    if (senderHit) return senderHit;
  }
  // 3) 群聊：会话内出现过发言的成员
  return hit(conversationMemberKeys(store, conversation, cache), '群内成员');
}

/**
 * 综合判定：人员优先，其次文本（项目名/别名/关键词），都不命中返回 null。
 * @returns {{project: object, source: 'member'|'text', memberLabel: string, detail: string} | null}
 */
export function resolveProjectForMessage({
  projects,
  conversation,
  message,
  store,
  cache,
  byMember = true
} = {}) {
  if (byMember !== false) {
    const people = resolveProjectByPeople({ projects, conversation, message, store, cache });
    if (people) return people;
  }
  const text = matchProject(projects, `${(conversation && conversation.title) || ''} ${(message && message.text) || ''}`);
  if (text) return { project: text, source: 'text', memberLabel: '', detail: '文本匹配' };
  return null;
}

function unique(list) {
  return [...new Set((list || []).filter(Boolean))];
}
