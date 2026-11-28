/**
 * 資料庫存取層（SQLite / Cloudflare D1）：
 * 正式環境使用 Cloudflare D1（openD1），本機開發與測試使用 Node 24 內建 node:sqlite（server/sqliteNode.ts）。
 * 本檔案不引用 node:sqlite，確保 Wrangler 打包 Worker 時不會帶入 Node 專用模組。
 */
import type { D1Database } from '@cloudflare/workers-types';

/** 可以執行查詢的資料庫或交易介面 */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** 批次寫入的一筆 SQL 語句 */
export interface BatchStatement {
  sql: string;
  params?: readonly unknown[];
}

/** 統一的資料庫連線介面 */
export interface Db extends Queryable {
  /** 資料庫方言（固定為 sqlite） */
  readonly dialect: 'sqlite';
  /** 在交易中執行；fn 丟出例外時復原（D1 端由條件原子語句與樂觀鎖保證一致性） */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** 原子批次執行多筆寫入語句 */
  batch(stmts: readonly BatchStatement[]): Promise<void>;
  /** 關閉資料庫連線 */
  close(): Promise<void>;
}

/** SQLite 允許綁定的參數型別 */
export type SqliteParam = string | number | null | Uint8Array;

/**
 * 正規化 SQL 綁定參數：
 * SQLite / D1 不支援 JS boolean 與 undefined，需轉為 1/0 與 null；Date 轉為 ISO 字串。
 */
export function normalizeParams(params: readonly unknown[] = []): SqliteParam[] {
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'string' || typeof v === 'number' || v instanceof Uint8Array) return v;
    return JSON.stringify(v);
  });
}

/** 將 SQLite 整數（0/1）或布林值轉為標準 boolean */
export function asBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1';
}

/** 將 SQLite 儲存的 JSON 字串或已解析物件轉為目標型別 */
export function parseJson<T>(v: unknown): T {
  if (typeof v === 'string') return JSON.parse(v) as T;
  return v as T;
}

/**
 * 產生 SQLite IN (...) 子句所需的佔位符與參數陣列。
 * 注意：空陣列時呼叫端應先短路，不要直接放進 IN ()。
 */
export function inClause(values: readonly unknown[]): { sql: string; params: unknown[] } {
  return {
    sql: values.map(() => '?').join(', '),
    params: [...values],
  };
}

/** 判斷錯誤是否為 SQLite / D1 唯一鍵或主鍵衝突 */
export function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  if (e.errcode === 2067 || e.errcode === 1555) return true;
  if (typeof e.code === 'string' && (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY')) {
    return true;
  }
  const msg = typeof e.message === 'string' ? e.message : '';
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed|SQLITE_CONSTRAINT/i.test(msg);
}

/**
 * 建立 Cloudflare D1 資料庫轉接層。
 * D1 的 Worker API 不支援跨 await 的互動式 BEGIN/COMMIT，
 * transaction() 會將查詢委派給同一組 D1 介面，並由各路由的條件更新與樂觀鎖保證併發正確性。
 */
export function openD1(d1: D1Database): Db {
  /** 執行單筆 SQL 並回傳資料列 */
  const runQuery = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const norm = normalizeParams(params);
    const stmt = norm.length ? d1.prepare(sql).bind(...norm) : d1.prepare(sql);
    const res = await stmt.all<T>();
    return res.results ?? [];
  };

  return {
    dialect: 'sqlite',
    query: runQuery,
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      return fn({ query: runQuery });
    },
    async batch(stmts: readonly BatchStatement[]): Promise<void> {
      if (!stmts.length) return;
      const prepared = stmts.map((s) => {
        const norm = normalizeParams(s.params ?? []);
        return norm.length ? d1.prepare(s.sql).bind(...norm) : d1.prepare(s.sql);
      });
      await d1.batch(prepared);
    },
    async close(): Promise<void> {
      // D1 生命週期由 Cloudflare Workers 平台管理
    },
  };
}

/** SQLite 完整初始結構（對齊 migrations/0001_init.sql） */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    email TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    is_parent INTEGER NOT NULL DEFAULT 0,
    is_teacher INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_login TEXT,
    CHECK (is_parent OR is_teacher)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(email))`,
  `CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    teacher_hash TEXT,
    owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    join_open INTEGER NOT NULL DEFAULT 1,
    chat_open INTEGER NOT NULL DEFAULT 1,
    gifts_open INTEGER NOT NULL DEFAULT 1,
    curriculum TEXT,
    class_password_hash TEXT,
    playground TEXT,
    content_rev INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS rooms_owner ON rooms (owner_id)`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    room_code TEXT REFERENCES rooms(code) ON DELETE CASCADE,
    parent_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    nickname TEXT NOT NULL,
    nickname_key TEXT NOT NULL,
    pin_hash TEXT,
    profile TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    UNIQUE (room_code, nickname_key)
  )`,
  `CREATE INDEX IF NOT EXISTS accounts_parent ON accounts (parent_id)`,
  `CREATE TABLE IF NOT EXISTS applied_ops (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    op_id TEXT NOT NULL,
    rejected_reason TEXT,
    applied_at TEXT NOT NULL,
    PRIMARY KEY (account_id, op_id)
  )`,
  `CREATE INDEX IF NOT EXISTS applied_ops_applied_at ON applied_ops (applied_at)`,
  `CREATE TABLE IF NOT EXISTS tokens (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    room_code TEXT REFERENCES rooms(code) ON DELETE CASCADE,
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    via TEXT NOT NULL DEFAULT 'class',
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS tokens_user ON tokens (user_id)`,
  `CREATE TABLE IF NOT EXISTS gifts (
    id TEXT PRIMARY KEY,
    room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
    from_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    to_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    from_nickname TEXT NOT NULL,
    to_nickname TEXT NOT NULL,
    item_id TEXT NOT NULL,
    price INTEGER NOT NULL,
    status TEXT NOT NULL,
    sender_seen INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS gifts_to_status ON gifts (to_id, status)`,
  `CREATE INDEX IF NOT EXISTS gifts_from_created ON gifts (from_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS gifts_status_created ON gifts (status, created_at)`,
  `CREATE TABLE IF NOT EXISTS email_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL,
    email TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS email_tokens_user ON email_tokens (user_id, purpose, created_at)`,
  `CREATE TABLE IF NOT EXISTS user_google_links (
    google_sub TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email TEXT,
    linked_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS user_google_links_user ON user_google_links (user_id)`,
  `CREATE TABLE IF NOT EXISTS class_members (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
    nickname TEXT NOT NULL,
    nickname_key TEXT NOT NULL,
    pin_hash TEXT,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (account_id, room_code),
    UNIQUE (room_code, nickname_key)
  )`,
  `CREATE TABLE IF NOT EXISTS claim_codes (
    code_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS claim_codes_account ON claim_codes (account_id)`,
  `CREATE TABLE IF NOT EXISTS rewards (
    id TEXT PRIMARY KEY,
    room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
    to_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    coins INTEGER NOT NULL DEFAULT 0,
    item_id TEXT,
    seen_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS rewards_unseen ON rewards (to_id, created_at) WHERE seen_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS class_packs (
    id TEXT PRIMARY KEY,
    room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
    title TEXT NOT NULL,
    pack TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS class_packs_room ON class_packs (room_code, created_at)`,
  `CREATE TABLE IF NOT EXISTS ai_usage (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_reports (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    room_code TEXT REFERENCES rooms(code) ON DELETE CASCADE,
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ai_reports_lookup ON ai_reports (kind, fingerprint)`,
  `CREATE INDEX IF NOT EXISTS ai_reports_created ON ai_reports (created_at)`,
  `CREATE TABLE IF NOT EXISTS visits (
    day TEXT NOT NULL,
    device_hash TEXT NOT NULL,
    host TEXT NOT NULL,
    first_at TEXT NOT NULL,
    PRIMARY KEY (day, device_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    owner TEXT NOT NULL,
    scope TEXT NOT NULL,
    status TEXT NOT NULL,
    result TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ai_jobs_owner_status ON ai_jobs (owner, status, created_at)`,
];

/** 目前資料表版本號 */
const CURRENT_SCHEMA_VERSION = 17;

/**
 * 冪等建立並初始化 SQLite 資料表結構（測試與本機開發用；正式 D1 環境由 wrangler d1 migrations 套用）。
 */
export async function migrate(db: Db): Promise<void> {
  await db.batch([
    ...SCHEMA_STATEMENTS.map((sql) => ({ sql })),
    { sql: 'INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)', params: [CURRENT_SCHEMA_VERSION] },
  ]);
}

/**
 * 清空所有資料（測試用；依外鍵相依順序刪除，保留資料表結構）。
 */
export async function resetDb(db: Db): Promise<void> {
  const tables = [
    'ai_jobs',
    'visits',
    'ai_reports',
    'ai_usage',
    'class_packs',
    'rewards',
    'claim_codes',
    'class_members',
    'user_google_links',
    'email_tokens',
    'gifts',
    'tokens',
    'applied_ops',
    'accounts',
    'rooms',
    'users',
  ];
  await db.batch(tables.map((t) => ({ sql: `DELETE FROM ${t}` })));
}

/**
 * 刪掉 30 天前的操作去重紀錄（伺服器啟動時與定期排程執行）。
 */
export async function pruneAppliedOps(db: Db, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
  await db.query('DELETE FROM applied_ops WHERE applied_at < ?', [cutoff]);
}
