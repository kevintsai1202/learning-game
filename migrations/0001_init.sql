-- 知識島大冒險 Cloudflare D1（SQLite）初始資料表結構（對齊原 v17 並新增 ai_jobs）

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS users (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(email));

CREATE TABLE IF NOT EXISTS rooms (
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
);
CREATE INDEX IF NOT EXISTS rooms_owner ON rooms (owner_id);

CREATE TABLE IF NOT EXISTS accounts (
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
);
CREATE INDEX IF NOT EXISTS accounts_parent ON accounts (parent_id);

CREATE TABLE IF NOT EXISTS applied_ops (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  op_id TEXT NOT NULL,
  rejected_reason TEXT,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (account_id, op_id)
);
CREATE INDEX IF NOT EXISTS applied_ops_applied_at ON applied_ops (applied_at);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  room_code TEXT REFERENCES rooms(code) ON DELETE CASCADE,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  via TEXT NOT NULL DEFAULT 'class',
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens (user_id);

CREATE TABLE IF NOT EXISTS gifts (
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
);
CREATE INDEX IF NOT EXISTS gifts_to_status ON gifts (to_id, status);
CREATE INDEX IF NOT EXISTS gifts_from_created ON gifts (from_id, created_at);
CREATE INDEX IF NOT EXISTS gifts_status_created ON gifts (status, created_at);

CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS email_tokens_user ON email_tokens (user_id, purpose, created_at);

CREATE TABLE IF NOT EXISTS user_google_links (
  google_sub TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  linked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS user_google_links_user ON user_google_links (user_id);

CREATE TABLE IF NOT EXISTS class_members (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  nickname TEXT NOT NULL,
  nickname_key TEXT NOT NULL,
  pin_hash TEXT,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (account_id, room_code),
  UNIQUE (room_code, nickname_key)
);

CREATE TABLE IF NOT EXISTS claim_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS claim_codes_account ON claim_codes (account_id);

CREATE TABLE IF NOT EXISTS rewards (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  coins INTEGER NOT NULL DEFAULT 0,
  item_id TEXT,
  seen_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rewards_unseen ON rewards (to_id, created_at) WHERE seen_at IS NULL;

CREATE TABLE IF NOT EXISTS class_packs (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  title TEXT NOT NULL,
  pack TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS class_packs_room ON class_packs (room_code, created_at);

CREATE TABLE IF NOT EXISTS ai_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS ai_reports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  room_code TEXT REFERENCES rooms(code) ON DELETE CASCADE,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_reports_lookup ON ai_reports (kind, fingerprint);
CREATE INDEX IF NOT EXISTS ai_reports_created ON ai_reports (created_at);

CREATE TABLE IF NOT EXISTS visits (
  day TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  host TEXT NOT NULL,
  first_at TEXT NOT NULL,
  PRIMARY KEY (day, device_hash)
);

CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_jobs_owner_status ON ai_jobs (owner, status, created_at);

INSERT OR IGNORE INTO schema_migrations (version) VALUES (17);
