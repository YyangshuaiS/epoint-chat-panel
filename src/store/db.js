/**
 * SQLite 存储层。
 *
 * 使用 Node 内置的 node:sqlite（Electron 40+ / Node 22.5+ 提供），
 * 因此插件无需编译任何原生模块。数据库文件放在 DSH 用户数据目录。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MIGRATIONS = [
  /* v1 —— 需求文档第 8 章数据模型 */ `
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
  `,
  /* v2 —— 超大原始 JSON 截断，控制单库体积 */ `
  UPDATE messages
  SET raw_json = substr(raw_json, 1, 8192) || char(10) || '…（已截断）'
  WHERE raw_json IS NOT NULL AND LENGTH(raw_json) > 8192;
  `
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
  if (current >= MIGRATIONS.length) return;
  for (let index = current; index < MIGRATIONS.length; index += 1) {
    store.exec(MIGRATIONS[index]);
  }
  store.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
}

export const SCHEMA_VERSION = MIGRATIONS.length;
