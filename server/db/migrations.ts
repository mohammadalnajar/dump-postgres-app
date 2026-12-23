/** Applied in order, once each. Never edit an entry that has been released: add a new one. */
export const migrations: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    totp_secret TEXT,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    password_changed_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE recovery_codes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    PRIMARY KEY (user_id, code_hash)
  ) STRICT;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('second-factor', 'full')),
    created_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    confirmed_at INTEGER NOT NULL,
    ip TEXT NOT NULL,
    user_agent TEXT NOT NULL
  ) STRICT;

  CREATE TABLE throttle (
    key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    blocked_until INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;

  CREATE TABLE databases (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    dbname TEXT NOT NULL,
    username TEXT NOT NULL,
    password TEXT,
    ssl_mode TEXT NOT NULL,
    ssl_root_cert TEXT,
    server_version TEXT,
    size_bytes INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    database_id TEXT NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    cron TEXT NOT NULL,
    timezone TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    options TEXT NOT NULL,
    retention TEXT NOT NULL,
    test_restore INTEGER NOT NULL,
    offsite INTEGER NOT NULL,
    heartbeat_url TEXT,
    next_run_at INTEGER,
    attempt INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    -- 0: all is well. 1: a warning was sent. 2: a failure was sent.
    alert_level INTEGER NOT NULL DEFAULT 0,
    alerted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX schedules_database ON schedules (database_id);

  -- What the app did. A run can fail; a failed run never leaves a backup behind.
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('backup', 'verify', 'restore', 'copy')),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'warning', 'failed', 'cancelled')),
    trigger TEXT NOT NULL,
    actor TEXT,
    database_id TEXT REFERENCES databases(id) ON DELETE SET NULL,
    database_name TEXT NOT NULL,
    schedule_id TEXT REFERENCES schedules(id) ON DELETE SET NULL,
    schedule_name TEXT,
    backup_id TEXT,
    input TEXT NOT NULL,
    steps TEXT NOT NULL,
    progress REAL,
    summary TEXT,
    error TEXT,
    log TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  ) STRICT;
  CREATE INDEX runs_created ON runs (created_at DESC);
  CREATE INDEX runs_database ON runs (database_id, created_at DESC);
  CREATE INDEX runs_schedule ON runs (schedule_id, created_at DESC);

  -- Complete backup files only. A row is written after the file has been closed and checked.
  CREATE TABLE backups (
    id TEXT PRIMARY KEY,
    database_id TEXT REFERENCES databases(id) ON DELETE SET NULL,
    database_name TEXT NOT NULL,
    schedule_id TEXT REFERENCES schedules(id) ON DELETE SET NULL,
    schedule_name TEXT,
    run_id TEXT,
    origin TEXT NOT NULL CHECK (origin IN ('app', 'v1', 'found')),
    path TEXT NOT NULL UNIQUE,
    local INTEGER NOT NULL DEFAULT 1,
    format TEXT NOT NULL CHECK (format IN ('custom', 'plain', 'tar')),
    compression TEXT NOT NULL,
    encrypted INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT,
    server_version TEXT,
    tool_version TEXT,
    encoding TEXT,
    contents TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    verification TEXT NOT NULL CHECK (verification IN ('unverified', 'intact', 'restorable', 'failed')),
    verification_detail TEXT,
    verified_at INTEGER,
    offsite_key TEXT,
    offsite_at INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX backups_created ON backups (created_at DESC);
  CREATE INDEX backups_database ON backups (database_id, created_at DESC);
  CREATE INDEX backups_schedule ON backups (schedule_id, created_at DESC);

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    ip TEXT,
    detail TEXT
  ) STRICT;
  CREATE INDEX audit_at ON audit (at DESC);
  `,
]
