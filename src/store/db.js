/**
 * SQLite 存储层。
 *
 * 使用 Node 内置的 node:sqlite（Electron 40+ / Node 22.5+ 提供），
 * 因此插件无需编译任何原生模块。数据库文件放在 DSH 用户数据目录。
 */
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MIGRATIONS = [
  {
    version: 1,
    // v1 —— 需求文档第 8 章数据模型
    sql: `
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    conversation_type INTEGER NOT NULL DEFAULT 1,
    target_id TEXT NOT NULL,
    title TEXT DEFAULT '',
    unread INTEGER DEFAULT 0,
    is_top INTEGER DEFAULT 0,
    notification_status INTEGER DEFAULT 0,
    project_id TEXT,
    last_msg_time INTEGER DEFAULT 0,
    last_sender_id TEXT,
    last_direction INTEGER,
    updated_at INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (
    message_uid TEXT PRIMARY KEY,
    message_id INTEGER,
    conversation_id TEXT NOT NULL,
    sender_id TEXT,
    sender_name TEXT,
    direction INTEGER,
    message_type TEXT,
    content_raw TEXT,
    content_text TEXT,
    sent_time INTEGER,
    is_read INTEGER DEFAULT 0,
    raw_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_msg_conv_time ON messages(conversation_id, sent_time);
  CREATE INDEX IF NOT EXISTS idx_msg_time ON messages(sent_time);

  CREATE TABLE IF NOT EXISTS profiles (
    target_id TEXT PRIMARY KEY,
    conversation_type INTEGER,
    name TEXT,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    title TEXT,
    summary TEXT,
    project_id TEXT,
    category TEXT,
    priority TEXT,
    status TEXT,
    ask TEXT,
    confidence REAL,
    source_msg_uids TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    due_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_todo_status ON todos(status, priority);

  CREATE TABLE IF NOT EXISTS todo_suppressions (
    id TEXT PRIMARY KEY,
    scope TEXT,
    scope_value TEXT,
    keywords TEXT,
    reason TEXT,
    expires_at INTEGER,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_supp ON todo_suppressions(scope, scope_value, expires_at);

  CREATE TABLE IF NOT EXISTS cases (
    id TEXT PRIMARY KEY,
    todo_id TEXT,
    title TEXT,
    project_id TEXT,
    status TEXT,
    context_json TEXT,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    case_id TEXT,
    kind TEXT,
    content TEXT,
    ai_meta TEXT,
    status TEXT,
    sent_uid TEXT,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS task_reports (
    id TEXT PRIMARY KEY,
    from_date TEXT,
    to_date TEXT,
    params_json TEXT,
    status TEXT,
    version INTEGER,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS task_items (
    id TEXT PRIMARY KEY,
    report_id TEXT,
    day TEXT,
    seq INTEGER,
    title TEXT,
    content TEXT,
    source_msg_uids TEXT,
    edited INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT,
    aliases TEXT,
    repo_project TEXT,
    repo_province TEXT,
    repo_product TEXT,
    claude_md_path TEXT,
    codegraph_index TEXT,
    keywords TEXT,
    owner TEXT
  );

  CREATE TABLE IF NOT EXISTS audit (
    id TEXT PRIMARY KEY,
    action TEXT,
    target TEXT,
    payload TEXT,
    result TEXT,
    operator TEXT,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_audit_time ON audit(created_at);

  CREATE TABLE IF NOT EXISTS scan_runs (
    id TEXT PRIMARY KEY,
    started_at INTEGER,
    finished_at INTEGER,
    candidates INTEGER,
    created INTEGER,
    errors TEXT
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    conversation_id TEXT PRIMARY KEY,
    oldest_loaded INTEGER DEFAULT 0,
    newest_loaded INTEGER DEFAULT 0,
    complete INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0
  );
  `
  },
  {
    version: 2,
    // v2 —— 超大原始 JSON 截断，控制单库体积
    sql: `
  UPDATE messages
  SET raw_json = substr(raw_json, 1, 8192) || char(10) || '…（已截断）'
  WHERE raw_json IS NOT NULL AND LENGTH(raw_json) > 8192;
  `
  },
  {
    version: 3,
    apply: migrateV3
  },
  {
    version: 4,
    apply: migrateV4
  },
  {
    version: 5,
    apply: migrateV5
  }
];

let cached = null;

/** 打开（或复用）数据库。 */
export async function openStore(path) {
  if (cached && cached.path === path && !cached.closed) return cached;
  if (cached && !cached.closed) cached.close();
  mkdirSync(dirname(path), { recursive: true });

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (error) {
    throw new Error(
      `当前运行时不支持内置 node:sqlite（${error instanceof Error ? error.message : String(error)}），无法打开本地库 ${path}`
    );
  }

  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');

  const store = {
    path,
    db,
    closed: false,
    exec(sql) {
      return db.exec(sql);
    },
    run(sql, ...params) {
      const stmt = db.prepare(sql);
      return stmt.run(...params);
    },
    all(sql, ...params) {
      const stmt = db.prepare(sql);
      return stmt.all(...params);
    },
    get(sql, ...params) {
      const stmt = db.prepare(sql);
      return stmt.get(...params);
    },
    /** 在一个事务里执行同步函数。 */
    transaction(fn) {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* 回滚失败时保留原始错误 */
        }
        throw error;
      }
    },
    close() {
      if (store.closed) return;
      store.closed = true;
      try {
        db.close();
      } catch {
        /* 关闭失败不阻断卸载 */
      }
      if (cached === store) cached = null;
    }
  };

  migrate(store);
  cached = store;
  return store;
}

function migrate(store) {
  const row = store.get('PRAGMA user_version');
  const current = Number((row && (row.user_version ?? Object.values(row)[0])) || 0);
  const target = MIGRATIONS[MIGRATIONS.length - 1].version;
  if (current >= target) return;
  // 升级前留一份可回滚快照：旧库一旦改写结构就无法简单倒退
  let backup = '';
  try {
    backup = backupDatabase(store, current);
  } catch (error) {
    throw new Error(
      `数据库迁移前备份失败，已中止升级：${error instanceof Error ? error.message : String(error)}`
    );
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    if (migration.sql) store.exec(migration.sql);
    if (typeof migration.apply === 'function') migration.apply(store);
    store.exec(`PRAGMA user_version = ${migration.version}`);
  }
  try {
    store.run(
      'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      `migrate-${current}-${target}-${Date.now()}`,
      'db.migrate',
      `${current}->${target}`,
      JSON.stringify({ backup, target }),
      'ok',
      'system',
      Date.now()
    );
  } catch {
    /* 审计写入失败不影响迁移结果 */
  }
}

/** 迁移前备份：WAL 先 checkpoint 再复制，保证快照完整。 */
function backupDatabase(store, fromVersion) {
  try {
    store.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* 有连接占用时退化为普通复制，仍好过没有快照 */
  }
  const dir = join(dirname(store.path), 'backup');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const target = join(dir, `panel-v${fromVersion}-${stamp}.db`);
  copyFileSync(store.path, target);
  // 同时保留 WAL，恢复时把两个文件一起放回才能拿到完整快照
  try {
    copyFileSync(`${store.path}-wal`, `${target}-wal`);
  } catch {
    /* 没有 WAL 或复制失败时，主库文件仍可用 */
  }
  // 只保留最近 6 份快照，避免备份把磁盘占满
  try {
    const files = readdirSync(dir)
      .filter((name) => /^panel-v\d+-\d+\.db$/.test(name))
      .sort()
      .reverse();
    for (const name of files.slice(6)) rmSync(join(dir, name), { force: true });
  } catch {
    /* 清理失败不影响迁移 */
  }
  return target;
}

/**
 * v3 —— 事项驱动。
 *
 * - message_analysis：每条消息只有一次自动分析终态；
 * - todo_messages / todo_events：事项的来源消息与时间线；
 * - todos 补稳定身份、责任、时效与并发版本字段；
 * - drafts 拆出 IM 正文（reply_text）与内部诊断材料。
 */
function migrateV3(store) {
  const columnsOf = (table) => new Set(store.all(`PRAGMA table_info(${table})`).map((row) => String(row.name)));
  const addColumn = (table, name, ddl) => {
    if (columnsOf(table).has(name)) return;
    store.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };

  store.transaction(() => {
    // todos：稳定身份 + 责任 + 时效 + 乐观并发
    addColumn('todos', 'topic_key', "topic_key TEXT DEFAULT ''");
    addColumn('todos', 'responsibility', "responsibility TEXT DEFAULT ''");
    addColumn('todos', 'first_source_at', 'first_source_at INTEGER DEFAULT 0');
    addColumn('todos', 'last_activity_at', 'last_activity_at INTEGER DEFAULT 0');
    addColumn('todos', 'needs_action_since', 'needs_action_since INTEGER DEFAULT 0');
    addColumn('todos', 'snoozed_until', 'snoozed_until INTEGER DEFAULT 0');
    addColumn('todos', 'expired_at', 'expired_at INTEGER DEFAULT 0');
    addColumn('todos', 'analysis_status', "analysis_status TEXT DEFAULT 'idle'");
    addColumn('todos', 'version', 'version INTEGER DEFAULT 1');
    addColumn('todos', 'merged_into', 'merged_into TEXT');
    addColumn('todos', 'notification_status', 'notification_status INTEGER DEFAULT 0');
    addColumn('todos', 'last_message_uid', "last_message_uid TEXT DEFAULT ''");
    addColumn('todos', 'anchor_message_uid', "anchor_message_uid TEXT DEFAULT ''");
    addColumn('todos', 'request_index', 'request_index INTEGER DEFAULT 0');
    addColumn('todos', 'is_pinned', 'is_pinned INTEGER DEFAULT 0');

    // messages：结构化 @ 与引用关系（规则判责不再依赖显示名）
    addColumn('messages', 'mentioned_ids', "mentioned_ids TEXT DEFAULT ''");
    addColumn('messages', 'mentioned_all', 'mentioned_all INTEGER DEFAULT 0');
    addColumn('messages', 'refer_user_id', "refer_user_id TEXT DEFAULT ''");
    // 落库时间：用于识别"迟到入库的历史消息"（只记过期，不建卡）
    addColumn('messages', 'synced_at', 'synced_at INTEGER DEFAULT 0');

    // drafts：IM 正文与内部分析分离
    addColumn('drafts', 'reply_text', "reply_text TEXT DEFAULT ''");
    addColumn('drafts', 'internal_summary', "internal_summary TEXT DEFAULT '[]'");
    addColumn('drafts', 'evidence_json', "evidence_json TEXT DEFAULT '[]'");
    addColumn('drafts', 'missing_json', "missing_json TEXT DEFAULT '[]'");
    addColumn('drafts', 'based_on_version', 'based_on_version INTEGER DEFAULT 0');
    addColumn('drafts', 'version', 'version INTEGER DEFAULT 1');
    addColumn('drafts', 'mode', "mode TEXT DEFAULT 'answer'");

    store.exec(`
      CREATE TABLE IF NOT EXISTS message_analysis (
        message_uid TEXT PRIMARY KEY,
        conversation_id TEXT,
        decision TEXT,
        todo_id TEXT,
        decisions_json TEXT,
        responsibility TEXT DEFAULT '',
        attempts INTEGER DEFAULT 0,
        next_retry_at INTEGER DEFAULT 0,
        analyzed_at INTEGER DEFAULT 0,
        error TEXT,
        generator_version TEXT,
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ma_pending ON message_analysis(decision, next_retry_at);
      CREATE INDEX IF NOT EXISTS idx_ma_conv ON message_analysis(conversation_id, analyzed_at);

      CREATE TABLE IF NOT EXISTS todo_messages (
        todo_id TEXT NOT NULL,
        message_uid TEXT NOT NULL,
        relation TEXT NOT NULL DEFAULT 'source',
        sent_time INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT 0,
        PRIMARY KEY (todo_id, message_uid)
      );
      CREATE INDEX IF NOT EXISTS idx_tm_msg ON todo_messages(message_uid);
      CREATE INDEX IF NOT EXISTS idx_tm_todo_time ON todo_messages(todo_id, sent_time);

      CREATE TABLE IF NOT EXISTS todo_events (
        id TEXT PRIMARY KEY,
        todo_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT,
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_te_todo_time ON todo_events(todo_id, created_at);
    `);

    // 旧状态映射：new/in_progress/follow_up → open，replied → waiting
    store.exec(`
      UPDATE todos SET status = 'open' WHERE status IN ('new', 'in_progress', 'follow_up');
      UPDATE todos SET status = 'waiting' WHERE status = 'replied';
      UPDATE todos SET topic_key = 'legacy-' || id WHERE topic_key IS NULL OR topic_key = '';
      UPDATE todos SET first_source_at = COALESCE(created_at, 0) WHERE first_source_at IS NULL OR first_source_at = 0;
      UPDATE todos SET last_activity_at = COALESCE(NULLIF(updated_at, 0), created_at, 0) WHERE last_activity_at IS NULL OR last_activity_at = 0;
      UPDATE todos SET needs_action_since = COALESCE(created_at, 0)
        WHERE (needs_action_since IS NULL OR needs_action_since = 0) AND status = 'open';
      UPDATE todos SET responsibility = CASE WHEN substr(conversation_id, 1, 2) = '1_' THEN 'direct' ELSE 'possible' END
        WHERE responsibility IS NULL OR responsibility = '';
      UPDATE todos SET analysis_status = 'idle' WHERE analysis_status IS NULL OR analysis_status = '';
      UPDATE drafts SET reply_text = COALESCE(NULLIF(reply_text, ''), content) WHERE reply_text IS NULL OR reply_text = '';
      UPDATE drafts SET mode = 'legacy' WHERE mode IS NULL OR mode = '' OR (mode = 'answer' AND kind = 'answer');
    `);

    // 审计兜底：旧草稿一律标为 legacy（四段式长文，不再默认当 IM 正文）
    store.exec("UPDATE drafts SET mode = 'legacy' WHERE created_at < (SELECT COALESCE(MAX(created_at), 0) FROM drafts) + 1 AND content LIKE '%## 问题判断%'");

    // 回填事项与消息的关系
    const rows = store.all("SELECT id, source_msg_uids, created_at, first_source_at FROM todos");
    for (const row of rows) {
      let uids = [];
      try {
        const parsed = JSON.parse(row.source_msg_uids || '[]');
        if (Array.isArray(parsed)) uids = parsed.map((uid) => String(uid || '')).filter(Boolean);
      } catch {
        uids = [];
      }
      for (const uid of uids.slice(0, 50)) {
        const message = store.get('SELECT sent_time FROM messages WHERE message_uid = ?', uid);
        store.run(
          `INSERT OR IGNORE INTO todo_messages (todo_id, message_uid, relation, sent_time, created_at)
           VALUES (?, ?, 'source', ?, ?)`,
          row.id,
          uid,
          Number((message && message.sent_time) || 0),
          Number(row.created_at) || Date.now()
        );
      }
      if (!store.get('SELECT id FROM todo_events WHERE todo_id = ? LIMIT 1', row.id)) {
        store.run(
          'INSERT INTO todo_events (id, todo_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
          `ev-created-${row.id}`,
          row.id,
          'created',
          JSON.stringify({ migrated: true, fromVersion: 2 }),
          Number(row.created_at) || Date.now()
        );
      }
    }

    // 活跃事项主题唯一：并发重复建卡的最后一道闸门
    store.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_todo_active_topic
      ON todos(conversation_id, topic_key)
      WHERE status IN ('open', 'waiting') AND topic_key <> '' AND merged_into IS NULL;
      CREATE INDEX IF NOT EXISTS idx_todo_queue
      ON todos(status, responsibility, needs_action_since);
      CREATE INDEX IF NOT EXISTS idx_todo_activity ON todos(last_activity_at);
    `);
  });
}

/**
 * v4 —— 项目归属来源。
 *
 * 项目可能是「按人员」判定的（配置了 members），也可能是文本关键词或模型给的。
 * 记录来源才能在面板上说清楚"为什么是这个项目"，并在人员配置变化后允许纠正。
 */
function migrateV4(store) {
  const columns = new Set(store.all('PRAGMA table_info(todos)').map((row) => String(row.name)));
  if (!columns.has('project_source')) store.exec("ALTER TABLE todos ADD COLUMN project_source TEXT DEFAULT ''");
  if (!columns.has('project_member')) store.exec("ALTER TABLE todos ADD COLUMN project_member TEXT DEFAULT ''");
  store.exec("CREATE INDEX IF NOT EXISTS idx_todo_project ON todos(project_id, status);");
}

/**
 * v5 —— 排查闭环与解决复核（2026-12-03 设计文档第 2 / 9 节）。
 *
 * - cases 升级为排查会话载体：invest_status 状态机、轮次、结论、等待时间；
 * - investigation_turns：每轮排查的判定与追问记录，时间线可回溯；
 * - todos 补解决复核字段：上次复核时间（幂等）与疑似已解决标记。
 */
function migrateV5(store) {
  const columnsOf = (table) => new Set(store.all(`PRAGMA table_info(${table})`).map((row) => String(row.name)));
  const addColumn = (table, name, ddl) => {
    if (columnsOf(table).has(name)) return;
    store.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  store.transaction(() => {
    addColumn('cases', 'invest_status', "invest_status TEXT DEFAULT 'idle'");
    addColumn('cases', 'round', 'round INTEGER DEFAULT 0');
    addColumn('cases', 'conclusion_json', "conclusion_json TEXT DEFAULT ''");
    addColumn('cases', 'awaiting_since', 'awaiting_since INTEGER DEFAULT 0');
    addColumn('cases', 'last_reply_at', 'last_reply_at INTEGER DEFAULT 0');
    addColumn('todos', 'last_resolved_check_at', 'last_resolved_check_at INTEGER DEFAULT 0');
    addColumn('todos', 'suspected_resolved_at', 'suspected_resolved_at INTEGER DEFAULT 0');
    store.exec(`
      CREATE TABLE IF NOT EXISTS investigation_turns (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        input_version INTEGER DEFAULT 0,
        evidence_json TEXT DEFAULT '[]',
        missing_json TEXT DEFAULT '[]',
        followup_text TEXT DEFAULT '',
        sent_uid TEXT DEFAULT '',
        error TEXT DEFAULT '',
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_it_case ON investigation_turns(case_id, round);
    `);
  });
}

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
