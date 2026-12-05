-- 0001_init.sql — PostgreSQL schema for FamilyCircle
-- Run with: DATABASE_URL=postgres://… npm run migrate

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  phone           TEXT NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at   TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash          TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token          TEXT NOT NULL,
  user_agent          TEXT,
  created_at          TIMESTAMPTZ NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  last_used_at        TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS family_servers (
  id            TEXT PRIMARY KEY,
  invite_code   TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  host_user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_family_servers_invite ON family_servers(invite_code);
CREATE INDEX IF NOT EXISTS idx_family_servers_host ON family_servers(host_user_id);

CREATE TABLE IF NOT EXISTS family_members (
  id                TEXT PRIMARY KEY,
  family_server_id  TEXT NOT NULL REFERENCES family_servers(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role              TEXT NOT NULL CHECK (role IN ('host','member')),
  status            TEXT NOT NULL CHECK (status IN ('pending','approved','revoked')),
  display_name      TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at       TIMESTAMPTZ,
  last_seen         TIMESTAMPTZ,
  UNIQUE (family_server_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_family_members_server ON family_members(family_server_id);
CREATE INDEX IF NOT EXISTS idx_family_members_user ON family_members(user_id);
CREATE INDEX IF NOT EXISTS idx_family_members_status ON family_members(family_server_id, status);

CREATE TABLE IF NOT EXISTS locations (
  id                TEXT PRIMARY KEY,
  family_server_id  TEXT NOT NULL REFERENCES family_servers(id) ON DELETE CASCADE,
  member_id         TEXT NOT NULL UNIQUE REFERENCES family_members(id) ON DELETE CASCADE,
  latitude          TEXT NOT NULL,   -- AES-256-GCM encrypted at rest
  longitude         TEXT NOT NULL,   -- AES-256-GCM encrypted at rest
  accuracy          REAL,
  heading           REAL,
  speed             REAL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_locations_server ON locations(family_server_id);
CREATE INDEX IF NOT EXISTS idx_locations_updated ON locations(updated_at);

CREATE TABLE IF NOT EXISTS permissions (
  id                  TEXT PRIMARY KEY,
  family_server_id    TEXT NOT NULL REFERENCES family_servers(id) ON DELETE CASCADE,
  member_id           TEXT NOT NULL UNIQUE REFERENCES family_members(id) ON DELETE CASCADE,
  can_view_members    INTEGER NOT NULL DEFAULT 1,
  can_share_location  INTEGER NOT NULL DEFAULT 1,
  can_view_host       INTEGER NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_permissions_server ON permissions(family_server_id);

CREATE TABLE IF NOT EXISTS family_settings (
  family_server_id   TEXT PRIMARY KEY REFERENCES family_servers(id) ON DELETE CASCADE,
  host_visible       INTEGER NOT NULL DEFAULT 0,
  member_visibility  INTEGER NOT NULL DEFAULT 1,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS safety_alerts (
  id                TEXT PRIMARY KEY,
  family_server_id  TEXT NOT NULL REFERENCES family_servers(id) ON DELETE CASCADE,
  member_id         TEXT NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type              TEXT NOT NULL DEFAULT 'sos',
  message           TEXT,
  latitude          TEXT,
  longitude         TEXT,
  accuracy          REAL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at       TIMESTAMPTZ,
  resolved_by       TEXT
);
CREATE INDEX IF NOT EXISTS idx_safety_alerts_server ON safety_alerts(family_server_id, created_at);

CREATE TABLE IF NOT EXISTS trusted_contacts (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL,   -- AES-256-GCM encrypted at rest
  relation    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trusted_contacts_user ON trusted_contacts(user_id);

CREATE TABLE IF NOT EXISTS geocode_cache (
  cache_key   TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_geocode_cache_expires ON geocode_cache(expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id                TEXT PRIMARY KEY,
  family_server_id  TEXT,
  actor_user_id     TEXT,
  action            TEXT NOT NULL,
  target_user_id    TEXT,
  detail            TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_server ON audit_log(family_server_id, created_at);
