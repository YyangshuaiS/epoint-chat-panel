/**
 * 会话与消息的增量同步（需求文档 6.1 / 7.5）。
 *
 * 策略：
 * 1. 拉全量会话列表，upsert 到 conversations；
 * 2. 每个会话从「本地最新消息时间」开始，向上（before=true）翻页补齐缺口，
 *    直到 hasMore=false 或到达页数上限；
 * 3. messageUId 唯一，重复插入忽略；
 * 4. 首条 direction=1 的 senderUserId 推断为本账号 userId 并落 settings。
 */
import { normalizeMessage, conversationIdOf } from '../parse/message.js';

const PAGE_SIZE = 50;

export class Syncer {
  constructor({ bridge, store, config, logger, onProgress }) {
    this.bridge = bridge;
    this.store = store;
    this.config = config;
    this.logger = logger;
    this.onProgress = onProgress || (() => {});
    this.running = false;
    // 重启后也要能走增量：从上次同步时间恢复
    const saved = store.get("SELECT value FROM settings WHERE key = 'lastSyncAt'");
    this.lastSyncAt = saved && Number(saved.value) ? Number(saved.value) : 0;
    this.lastError = null;
  }

  /** 同步状态。 */
  status() {
    return {
      running: this.running,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError
    };
  }

  /** 自己的 userId（由消息方向推断）。 */
  myUserId() {
    const row = this.store.get("SELECT value FROM settings WHERE key = 'myUserId'");
    return row ? row.value : '';
  }

  /**
   * 执行一次同步。
   * @param {{force?: boolean, incremental?: boolean, onProgress?: Function}} options
   *   incremental=true 时只处理「有更新」的会话（定时同步用），
   *   否则遍历全部会话（首次全量或手动全量）。
   */
  async run(options = {}) {
    if (this.running) return { skipped: true, reason: 'already-running' };
    this.running = true;
    const startedAt = Date.now();
    const progress = options.onProgress || this.onProgress;
    let added = 0;
    try {
      const all = await this.bridge.listConversations({ pageSize: 50 });
      progress({ phase: 'conversations', done: 0, total: all.length, added: 0 });
      this.upsertConversations(all);

      // 增量模式：只碰上次同步之后有新消息的会话，避免每轮扫 400+ 会话
      let conversations = all;
      if (options.incremental && this.lastSyncAt) {
        const since = this.lastSyncAt - 5 * 60 * 1000;
        conversations = all.filter((conv) => Number(conv.sentTime || (conv.latestMessage && conv.latestMessage.sentTime) || 0) > since);
      }

      let index = 0;
      for (const conv of conversations) {
        index += 1;
        try {
          added += await this.syncConversation(conv);
        } catch (error) {
          this.logger.warn(`同步会话失败 ${conv.conversationTitle || conv.targetId}: ${error instanceof Error ? error.message : String(error)}`);
        }
        progress({ phase: 'messages', done: index, total: conversations.length, added });
      }

      this.lastSyncAt = Date.now();
      this.lastError = null;
      this.setSetting('lastSyncAt', String(this.lastSyncAt));
      const ms = Date.now() - startedAt;
      // 同步收尾：补全发送者姓名（私聊取会话标题，群聊走 get_profile）
      try {
        await this.enrichNames();
      } catch (error) {
        this.logger.warn(`补全发送者姓名失败：${error instanceof Error ? error.message : String(error)}`);
      }
      progress({ phase: 'done', done: conversations.length, total: conversations.length, added });
      return { added, total: this.messageCount(), ms, conversations: conversations.length };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** 会话列表落库。 */
  upsertConversations(list) {
    const now = Date.now();
    this.store.transaction(() => {
      for (const raw of list) {
        if (!raw || raw.targetId === undefined) continue;
        const type = Number(raw.conversationType) || 1;
        const id = conversationIdOf(type, raw.targetId);
        const latest = raw.latestMessage || {};
        const latestTime = Number(raw.sentTime || latest.sentTime || 0);
        this.store.run(
          `INSERT INTO conversations (id, conversation_type, target_id, title, unread, is_top, notification_status,
             last_msg_time, last_sender_id, last_direction, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             unread = excluded.unread,
             is_top = excluded.is_top,
             notification_status = excluded.notification_status,
             last_msg_time = MAX(conversations.last_msg_time, excluded.last_msg_time),
             last_sender_id = excluded.last_sender_id,
             last_direction = excluded.last_direction,
             updated_at = excluded.updated_at`,
          id,
          type,
          String(raw.targetId),
          String(raw.conversationTitle || raw.title || ''),
          Number(raw.unreadMessageCount || 0),
          raw.isTop ? 1 : 0,
          Number(raw.notificationStatus || 0),
          latestTime,
          String(latest.senderUserId || ''),
          latest.messageDirection === undefined ? null : Number(latest.messageDirection),
          now
        );
      }
    });
  }

  /** 单个会话的向上翻页补齐。 */
  async syncConversation(conv) {
    const type = Number(conv.conversationType) || 1;
    const targetId = String(conv.targetId);
    const id = conversationIdOf(type, targetId);
    const state = this.store.get('SELECT * FROM sync_state WHERE conversation_id = ?', id);
    const localNewest = Number(
      (this.store.get('SELECT MAX(sent_time) AS t FROM messages WHERE conversation_id = ?', id) || {}).t || 0
    );

    // 起点：本地最新时间（首轮为 0，从最新一条开始）
    let cursor = localNewest || 0;
    let hasMore = true;
    let pages = 0;
    let added = 0;
    const maxPages = Number(this.config.maxPagesPerConversation || 600);

    // 增量：先补「本地最新之后」的新消息
    if (localNewest > 0) {
      added += await this.fetchDownward({ type, targetId, id, since: localNewest });
    }

    // 历史续拉：若上次没拉完（complete=0），从已加载的最早时间继续向上，而不是每次重头翻
    if (state && !Number(state.complete) && Number(state.oldest_loaded) > 0) {
      cursor = Number(state.oldest_loaded);
    } else {
      cursor = localNewest || 0;
    }

    while (hasMore && pages < maxPages) {
      pages += 1;
      const page = await this.bridge.history({
        conversationType: type,
        targetId,
        timestamp: cursor,
        count: PAGE_SIZE,
        before: true
      });
      const list = page.list || [];
      if (!list.length) break;

      const oldest = this.insertMessages(list, { type, targetId });
      added += oldest.inserted;

      const minTime = list.reduce((min, item) => {
        const t = Number(item && item.sentTime ? item.sentTime : 0);
        return t && (!min || t < min) ? t : min;
      }, 0);
      const progressed = minTime && (!cursor || minTime < cursor);
      cursor = progressed ? minTime : 0;
      hasMore = Boolean(page.hasMore) && progressed && pages < maxPages;
      if (!progressed) break;
    }

    // 记录同步状态
    const newest = Number(
      (this.store.get('SELECT MAX(sent_time) AS t FROM messages WHERE conversation_id = ?', id) || {}).t || 0
    );
    const oldest = Number(
      (this.store.get('SELECT MIN(sent_time) AS t FROM messages WHERE conversation_id = ?', id) || {}).t || 0
    );
    this.store.run(
      `INSERT INTO sync_state (conversation_id, oldest_loaded, newest_loaded, complete, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         oldest_loaded = excluded.oldest_loaded,
         newest_loaded = excluded.newest_loaded,
         complete = excluded.complete,
         updated_at = excluded.updated_at`,
      id,
      oldest,
      newest,
      hasMore ? 0 : 1,
      Date.now()
    );
    if (state && added === 0 && !hasMore) return 0;
    return added;
  }

  /** 增量：取比本地最新更新的消息（before=false 向下翻）。 */
  async fetchDownward({ type, targetId, id, since }) {
    let added = 0;
    let cursor = since;
    for (let page = 0; page < 20; page += 1) {
      const result = await this.bridge.history({
        conversationType: type,
        targetId,
        timestamp: cursor,
        count: PAGE_SIZE,
        before: false
      });
      const list = result.list || [];
      if (!list.length) break;
      added += this.insertMessages(list, { type, targetId }).inserted;
      const maxTime = list.reduce((max, item) => {
        const t = Number(item && item.sentTime ? item.sentTime : 0);
        return t > max ? t : max;
      }, 0);
      if (!maxTime || maxTime <= cursor) break;
      cursor = maxTime;
      if (!result.hasMore) break;
    }
    return added;
  }

  /** 批量插入消息，返回新增条数与推断出的 userId。 */
  insertMessages(list, { type, targetId }) {
    const convId = conversationIdOf(type, targetId);
    let inserted = 0;
    const knownNames = this.profileNames();
    this.store.transaction(() => {
      for (const raw of list) {
        const message = normalizeMessage(raw, { conversationType: type, targetId });
        if (!message) continue;
        if (message.direction === 1 && message.senderId && !this.myUserId()) {
          this.setSetting('myUserId', message.senderId);
        }
        const senderName =
          message.direction === 1 ? '我' : knownNames.get(message.senderId) || message.senderId.slice(0, 8);
        const mentioned = message.mentioned || { userIds: [], all: false };
        const changes = this.store.run(
          `INSERT OR IGNORE INTO messages
             (message_uid, message_id, conversation_id, sender_id, sender_name, direction, message_type,
              content_raw, content_text, sent_time, is_read, raw_json, mentioned_ids, mentioned_all, refer_user_id, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          message.uid,
          message.messageId,
          convId,
          message.senderId,
          senderName,
          message.direction,
          message.type,
          JSON.stringify(message.raw && message.raw.content !== undefined ? message.raw.content : null),
          message.text,
          message.sentTime,
          1,
          // 原始 JSON 只用于回溯，超大消息截断存储，避免单条撑大数据库
          truncateJson(JSON.stringify(message.raw)),
          mentioned.userIds.join(','),
          mentioned.all ? 1 : 0,
          message.referUserId || '',
          Date.now()
        );
        if (changes && (changes.changes || changes.changes === 0 ? changes.changes : 0) > 0) inserted += 1;
      }
    });
    return { inserted };
  }

  profileNames() {
    const map = new Map();
    for (const row of this.store.all('SELECT target_id, name FROM profiles')) {
      if (row.name) map.set(row.target_id, row.name);
    }
    return map;
  }

  /**
   * 补全发送者姓名：
   * 1. 私聊会话的标题就是对方名字，直接回填；
   * 2. 群聊里出现但本地没有资料的 userId，批量走 get_profile；
   * 3. 两类结果都写回 profiles 与 messages.sender_name。
   */
  async enrichNames() {
    // 0) 先拿到自己的显示名，供「群聊 @我」规则使用
    const myUserId = this.myUserId();
    if (myUserId && !this.store.get("SELECT value FROM settings WHERE key = 'selfName'")) {
      try {
        const items = await this.bridge.profiles([{ conversationType: 1, targetId: myUserId }]);
        const me = (items || [])[0];
        if (me && me.name) this.setSetting('selfName', String(me.name));
      } catch {
        /* 取不到自己的名字不影响补全 */
      }
    }

    // 1) 私聊：用会话标题补
    this.store.run(
      `UPDATE messages SET sender_name = (
         SELECT c.title FROM conversations c
         WHERE c.conversation_type = 1 AND c.target_id = messages.sender_id
         LIMIT 1)
       WHERE direction <> 1 AND sent_time > ?
         AND EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_type = 1 AND c.target_id = messages.sender_id AND c.title <> '')
         AND (sender_name IS NULL OR sender_name = '' OR sender_name = substr(sender_id, 1, 8))`,
      Date.now() - 60 * 24 * 3600 * 1000
    );

    // 2) 群成员：找出还没有名字的 sender
    const rows = this.store.all(
      `SELECT DISTINCT m.sender_id AS senderId
       FROM messages m
       WHERE m.sender_id <> '' AND m.direction <> 1
         AND (m.sender_name IS NULL OR m.sender_name = '' OR m.sender_name = substr(m.sender_id, 1, 8))
       LIMIT 600`
    );
    const unknown = rows
      .map((row) => row.senderId)
      .filter((id) => id && id.length > 8 && !this.profileNames().has(id));
    if (!unknown.length) return { resolved: 0 };

    let resolved = 0;
    for (let start = 0; start < unknown.length; start += 40) {
      const chunk = unknown.slice(start, start + 40).map((id) => ({ conversationType: 1, targetId: id }));
      let items = [];
      try {
        items = await this.bridge.profiles(chunk);
      } catch (error) {
        this.logger.warn(`get_profile 失败：${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      const now = Date.now();
      for (const item of items || []) {
        if (!item || !item.targetId || !item.name) continue;
        this.store.run(
          `INSERT INTO profiles (target_id, conversation_type, name, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(target_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
          String(item.targetId),
          Number(item.conversationType) || 1,
          String(item.name),
          now
        );
        this.store.run(
          'UPDATE messages SET sender_name = ? WHERE sender_id = ? AND direction <> 1',
          String(item.name),
          String(item.targetId)
        );
        resolved += 1;
      }
    }
    // 3) 资料补完后，把 messages 里仍是 ID 的记录用 profiles 再刷一遍
    this.store.run(
      `UPDATE messages SET sender_name = (
         SELECT p.name FROM profiles p WHERE p.target_id = messages.sender_id LIMIT 1)
       WHERE direction <> 1 AND (sender_name IS NULL OR sender_name = '' OR sender_name = substr(sender_id, 1, 8))
         AND EXISTS (SELECT 1 FROM profiles p WHERE p.target_id = messages.sender_id AND p.name <> '')`
    );
    return { resolved };
  }

  setSetting(key, value) {
    this.store.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value
    );
  }

  messageCount() {
    const row = this.store.get('SELECT COUNT(*) AS n FROM messages');
    return row ? Number(row.n) : 0;
  }
}

function total(list) {
  return Array.isArray(list) ? list.length : 0;
}

const MAX_RAW_JSON = 8192;

/** 原始 JSON 超过上限时截断（content_text 已保留正文，这里只做回溯兜底）。 */
function truncateJson(json) {
  if (!json) return null;
  if (json.length <= MAX_RAW_JSON) return json;
  return `${json.slice(0, MAX_RAW_JSON)}\n…（已截断，原长 ${json.length} 字符）`;
}
