/**
 * 旧待办迁移：保守合并 + 时效归档（重设计第 12 章）。
 *
 * 默认只预览，不写库。确认后再用 --apply 执行。
 *
 *   node scripts/migrate-items.mjs                 # 预览
 *   node scripts/migrate-items.mjs --apply         # 执行
 *   node scripts/migrate-items.mjs --json          # 输出机器可读预览
 *
 * 合并规则只做"共享同一来源消息"的保守连通合并，不按标题相似度乱合。
 * 每组保留一张主卡：继承最早的 needs_action_since、最新的 last_activity_at、
 * 最高优先级和全部消息关系；其余卡标记 merged 并记录 merged_into，不物理删除。
 */
import { dbPath, dataDir } from '../src/paths.js';
import { openStore } from '../src/store/db.js';
import { join } from 'node:path';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const asJson = args.includes('--json');
const idleDays = Number((args.find((item) => item.startsWith('--idle-days=')) || '').split('=')[1]) || 7;

const priorityRank = { high: 0, normal: 1, low: 2 };
const store = await openStore(dbPath());
// 面板可能正在后台分析，写事务前先容忍短暂的锁等待
store.exec('PRAGMA busy_timeout = 8000');
const now = Date.now();
const cutoff = now - idleDays * 24 * 3600 * 1000;

/** 只处理仍是活跃状态的旧卡（merged/done/dismissed 不动）。 */
const cards = store.all(
  `SELECT *,
          (SELECT MIN(sent_time) FROM todo_messages tm WHERE tm.todo_id = todos.id) AS first_message_at,
          (SELECT MAX(sent_time) FROM todo_messages tm WHERE tm.todo_id = todos.id) AS last_message_at
   FROM todos
   WHERE status IN ('open','waiting') AND merged_into IS NULL
   ORDER BY created_at ASC`
);

/** 卡片时间一律以消息发生时间为准，扫描/迁移时间只做审计。 */
function activityOf(card) {
  return Number(card.last_message_at) || Number(card.last_activity_at) || Number(card.updated_at) || 0;
}

/** 消息 → 卡 的倒排，用于连通分量。 */
const owners = new Map();
for (const card of cards) {
  const uids = store.all('SELECT message_uid FROM todo_messages WHERE todo_id = ?', card.id).map((row) => row.message_uid);
  if (!uids.length) {
    for (const uid of safeArray(card.source_msg_uids)) uids.push(uid);
  }
  card._uids = uids.filter(Boolean);
  for (const uid of card._uids) {
    if (!owners.has(uid)) owners.set(uid, []);
    owners.get(uid).push(card.id);
  }
}

/** 并查集：共享任一来源消息的两张卡视为同一组。 */
const parent = new Map(cards.map((card) => [card.id, card.id]));
function find(id) {
  let cursor = id;
  while (parent.get(cursor) !== cursor) {
    parent.set(cursor, parent.get(parent.get(cursor)));
    cursor = parent.get(cursor);
  }
  return cursor;
}
function union(a, b) {
  const ra = find(a);
  const rb = find(b);
  if (ra !== rb) parent.set(ra, rb);
}
for (const [, ids] of owners) {
  for (let index = 1; index < ids.length; index += 1) union(ids[0], ids[index]);
}

const groups = new Map();
for (const card of cards) {
  const root = find(card.id);
  if (!groups.has(root)) groups.set(root, []);
  groups.get(root).push(card);
}

const plan = [];
for (const [, members] of groups) {
  if (members.length <= 1) continue;
  // 主卡：标题信息量最大的一张优先，其次最早进入待处理，再比优先级。
  // 旧库里很多卡标题是"好的谢谢""你真拼命"这类闲聊，直接继承会让合并后的卡更差。
  const sorted = [...members].sort((a, b) => {
    const scoreDiff = titleScore(b.title) - titleScore(a.title);
    if (scoreDiff !== 0) return scoreDiff;
    const aSince = Number(a.needs_action_since) || Number(a.created_at) || 0;
    const bSince = Number(b.needs_action_since) || Number(b.created_at) || 0;
    if (aSince !== bSince) return aSince - bSince;
    const rankA = priorityRank[a.priority] === undefined ? 1 : priorityRank[a.priority];
    const rankB = priorityRank[b.priority] === undefined ? 1 : priorityRank[b.priority];
    return rankA - rankB;
  });
  const primary = sorted[0];
  plan.push({
    primary: { id: primary.id, title: primary.title, status: primary.status },
    merged: sorted.slice(1).map((card) => ({ id: card.id, title: card.title, status: card.status })),
    messageCount: [...new Set(members.flatMap((card) => card._uids))].length,
    lastActivityAt: Math.max(...members.map((card) => Number(card.last_activity_at) || Number(card.updated_at) || 0))
  });
}

/** 超过时效的卡：只归档，不写抑制。 */
const idle = cards.filter((card) => {
  if (Number(card.due_at) > 0 || Number(card.is_pinned)) return false;
  if (Number(card.snoozed_until) > now) return false;
  return activityOf(card) < cutoff;
});

/**
 * 旧引擎产出的噪声卡：寒暄、纯媒体、无信息量短标题。
 * 这些卡不该出现在主队列，但也不删数据——统一归档成 expired，可一键恢复。
 */
const noise = cards.filter((card) => {
  if (Number(card.due_at) > 0 || Number(card.is_pinned)) return false;
  return looksLikeNoise(card.title);
});

const orphanCases = Number(
  (store.get(
    `SELECT COUNT(*) AS n FROM cases WHERE todo_id IS NULL
       OR todo_id NOT IN (SELECT id FROM todos)`
  ) || {}).n || 0
);

const report = {
  schemaVersion: Number((store.get('PRAGMA user_version') || {}).user_version || 0),
  apply,
  db: dbPath(),
  dataDir: dataDir(),
  activeCards: cards.length,
  mergeGroups: plan.length,
  mergeCards: plan.reduce((sum, group) => sum + group.merged.length, 0),
  keptCards: cards.length - plan.reduce((sum, group) => sum + group.merged.length, 0),
  expiredCandidates: idle.length,
  noiseCandidates: noise.length,
  idleDays,
  orphanCases,
  groups: plan
};

if (asJson || !apply) {
  console.log(JSON.stringify({ ...report, groups: plan.slice(0, 30) }, null, 2));
  if (!apply) {
    console.log('\n以上为预览。确认无误后执行：node scripts/migrate-items.mjs --apply');
    store.close();
    process.exit(0);
  }
}

let mergedCount = 0;
let expiredCount = 0;
try {
  store.transaction(() => {
    // 旧引擎把「会话最近 12 条」都记成了来源消息，这里只保留最后一条作为触发来源，
    // 其余降级为上下文：时间线仍然完整，但不会再被当成"多条消息共用一张卡"的证据。
    const legacyCards = store.all(
      "SELECT id FROM todos WHERE topic_key LIKE 'legacy-%' AND status IN ('open','waiting') AND merged_into IS NULL"
    );
    for (const card of legacyCards) {
      const rows = store.all(
        'SELECT message_uid, sent_time FROM todo_messages WHERE todo_id = ? ORDER BY sent_time ASC',
        card.id
      );
      if (rows.length <= 1) continue;
      const lastUid = rows[rows.length - 1].message_uid;
      store.run(
        "UPDATE todo_messages SET relation = 'context' WHERE todo_id = ? AND message_uid <> ? AND relation IN ('source','supplement')",
        card.id,
        lastUid
      );
      store.run(
        "UPDATE todo_messages SET relation = 'source' WHERE todo_id = ? AND message_uid = ?",
        card.id,
        lastUid
      );
    }
    for (const group of plan) {
      const primaryId = group.primary.id;
      const primary = store.get('SELECT * FROM todos WHERE id = ?', primaryId);
      const memberRows = group.merged.map((item) => store.get('SELECT * FROM todos WHERE id = ?', item.id)).filter(Boolean);
      const lastActivity = Math.max(
        Number(primary.last_activity_at) || 0,
        ...memberRows.map((row) => Number(row.last_activity_at) || 0)
      );
      const earliestSince = Math.min(
        ...[primary, ...memberRows]
          .map((row) => Number(row.needs_action_since) || Infinity)
          .filter((value) => Number.isFinite(value))
      );
      const best = [primary, ...memberRows].reduce(
        (acc, row) => {
          const rank = priorityRank[row.priority] === undefined ? 1 : priorityRank[row.priority];
          return rank < acc.rank ? { rank, value: row.priority } : acc;
        },
        { rank: 9, value: 'normal' }
      );
      const bestSummary = [primary, ...memberRows]
        .map((row) => String(row.summary || '').trim())
        .sort((a, b) => b.length - a.length)[0] || primary.summary || '';
      store.run(
        `UPDATE todos SET last_activity_at = ?, needs_action_since = ?, priority = ?, summary = ?,
           version = version + 1, updated_at = ? WHERE id = ?`,
        lastActivity,
        Number.isFinite(earliestSince) ? earliestSince : primary.needs_action_since,
        best.value,
        bestSummary.slice(0, 500),
        now,
        primaryId
      );
      for (const row of memberRows) {
        store.run(
          'INSERT OR IGNORE INTO todo_messages (todo_id, message_uid, relation, sent_time, created_at) SELECT ?, message_uid, relation, sent_time, created_at FROM todo_messages WHERE todo_id = ?',
          primaryId,
          row.id
        );
        store.run('DELETE FROM todo_messages WHERE todo_id = ?', row.id);
        store.run(
          "UPDATE todos SET status = 'merged', merged_into = ?, version = version + 1, updated_at = ? WHERE id = ?",
          primaryId,
          now,
          row.id
        );
        store.run('UPDATE cases SET todo_id = ? WHERE todo_id = ?', primaryId, row.id);
        store.run(
          'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
          `merge-${row.id}`,
          primaryId,
          'merged',
          JSON.stringify({ from: row.id, title: row.title }),
          now
        );
        store.run(
          'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
          `merge-into-${row.id}`,
          row.id,
          'merged.into',
          JSON.stringify({ primary: primaryId }),
          now
        );
        mergedCount += 1;
      }
    }
    // ---- 用消息时间重算时效 ----
    // 旧卡的 created_at / updated_at 是扫描时间，不是消息发生时间；
    // 直接拿来当"等待多久"会给出完全错误的时效。
    store.exec(`
      UPDATE todos SET
        first_source_at = COALESCE((SELECT MIN(sent_time) FROM todo_messages tm WHERE tm.todo_id = todos.id), first_source_at),
        last_activity_at = COALESCE((SELECT MAX(sent_time) FROM todo_messages tm WHERE tm.todo_id = todos.id), last_activity_at)
      WHERE status IN ('open','waiting') AND merged_into IS NULL;
      UPDATE todos SET needs_action_since = COALESCE(
        (SELECT tm.sent_time FROM todo_messages tm WHERE tm.todo_id = todos.id AND tm.relation = 'source' ORDER BY tm.sent_time ASC LIMIT 1),
        needs_action_since)
      WHERE status = 'open' AND merged_into IS NULL;
      -- 会话最后一条是我发的：已经回过了，进等待，不再占主队列
      UPDATE todos SET status = 'waiting', needs_action_since = 0
      WHERE status = 'open' AND merged_into IS NULL
        AND (SELECT m.direction FROM messages m WHERE m.conversation_id = todos.conversation_id ORDER BY m.sent_time DESC LIMIT 1) = 1;
    `);

    // 重算之后重新判断归档对象
    const liveCards = store.all(
      `SELECT id, title, due_at, is_pinned, snoozed_until,
              (SELECT MAX(sent_time) FROM todo_messages tm WHERE tm.todo_id = todos.id) AS last_message_at
       FROM todos WHERE status IN ('open','waiting') AND merged_into IS NULL`
    );
    const expireList = [];
    for (const card of liveCards) {
      if (Number(card.due_at) > 0 || Number(card.is_pinned)) continue;
      if (Number(card.snoozed_until) > now) continue;
      if (looksLikeNoise(card.title)) {
        expireList.push({ id: card.id, reason: 'noise' });
      } else if (!Number(card.last_message_at) || Number(card.last_message_at) < cutoff) {
        expireList.push({ id: card.id, reason: 'idle' });
      }
    }
    for (const item of expireList) {
      const current = store.get('SELECT status, merged_into FROM todos WHERE id = ?', item.id);
      if (!current || current.status === 'merged' || current.status === 'expired' || current.status === 'done') continue;
      store.run(
        "UPDATE todos SET status = 'expired', expired_at = ?, version = version + 1, updated_at = ? WHERE id = ?",
        now,
        now,
        item.id
      );
      store.run(
        'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
        `expire-${item.id}`,
        item.id,
        'expired',
        JSON.stringify(item.reason === 'noise' ? { noise: true, migrated: true } : { idleDays, migrated: true }),
        now
      );
      expiredCount += 1;
    }
    store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      `migrate-items-${now}`,
      'migrate.items',
      'todos',
      JSON.stringify({ mergedCount, expiredCount, groups: plan.length }),
      'ok',
      'user',
      now
    );
  });
} catch (error) {
  console.error('迁移失败，已回滚：', error instanceof Error ? error.message : String(error));
  store.close();
  process.exit(1);
}

const after = {
  open: Number((store.get("SELECT COUNT(*) AS n FROM todos WHERE status = 'open' AND merged_into IS NULL") || {}).n || 0),
  waiting: Number((store.get("SELECT COUNT(*) AS n FROM todos WHERE status = 'waiting' AND merged_into IS NULL") || {}).n || 0),
  expired: Number((store.get("SELECT COUNT(*) AS n FROM todos WHERE status = 'expired'") || {}).n || 0),
  merged: Number((store.get("SELECT COUNT(*) AS n FROM todos WHERE status = 'merged'") || {}).n || 0)
};
console.log(
  apply
    ? JSON.stringify({ mergedCount, expiredCount, after }, null, 2)
    : JSON.stringify({ preview: true, after }, null, 2)
);
store.close();

/** 旧卡里明显不该进主队列的内容：寒暄、纯媒体、几乎没有信息量的短标题。 */
function looksLikeNoise(title) {
  const text = String(title || '').trim();
  const greeting = /^(好的|好滴|好|嗯|哦|噢|收到|可以|行|谢谢|感谢|哈哈|你真|辛苦了|明白|了解|在吗|ok|okay|稍等|能正常|应该就|已发|发你了)/i;
  const media = /^\[(图片|文件|语音|视频|表情|名片|合并转发|本地文件)\]/;
  if (!text) return true;
  if (media.test(text)) return true;
  // 分隔线包裹的系统通知，例如 "======测试应用批量重启结果通知=="
  if (/^[=\-#*—]{2,}/.test(text)) return true;
  if (/(通知|公告)$/.test(text) && text.length >= 8) return true;
  // 旧卡把"整段会话上下文"都记成了来源消息，所以不能用消息条数判断噪声，
  // 只看标题本身有没有信息量：寒暄、语气词、纯回应一律归档。
  if (greeting.test(text) && text.length <= 12) return true;
  if (titleScore(text) <= 1) return true;
  return false;
}

/** 标题信息量：寒暄/语气词最低，带具体内容的动宾短语最高。 */
function titleScore(title) {
  const text = String(title || '').trim();
  if (!text) return 0;
  if (/^(好的|好|嗯|哦|收到|可以|行|谢谢|感谢|哈哈|你真|辛苦了|ok)/i.test(text)) return 1;
  const chinese = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const hasDigits = /\d/.test(text);
  const hasLatin = /[A-Za-z]{3,}/.test(text);
  let score = chinese >= 6 ? 3 : chinese >= 3 ? 2 : 1;
  if (hasDigits || hasLatin) score += 1;
  return score;
}

function safeArray(text) {
  try {
    const parsed = JSON.parse(text || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
