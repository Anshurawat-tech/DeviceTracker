/*
 * 24-hour location trail.
 *
 * Until now `locations` held one row per member: the newest position, updated
 * in place. That is what "where is everyone now" needs and nothing more, and it
 * is why the app could honestly say it kept no history.
 *
 * This table keeps a moving window instead: every accepted position for 24
 * hours, encrypted exactly like the live one. Two consequences worth being
 * deliberate about:
 *
 *   • The window is the product. A trail that quietly grew older than a day
 *     would turn a "where have you been today" feature into permanent tracking.
 *     Rows older than the window are deleted on write and on read, so the table
 *     cannot outgrow it even if the sweeper never runs.
 *
 *   • Revoking someone or switching sharing off must erase the trail too, not
 *     just the pin. `familyService` already deletes `locations` on revoke; it
 *     deletes this table alongside it.
 *
 * Coordinates are AES-256-GCM ciphertext, same as `locations`, so a database
 * dump is not a map.
 */
CREATE TABLE IF NOT EXISTS location_history (
  id                TEXT PRIMARY KEY,
  family_server_id  TEXT NOT NULL REFERENCES family_servers(id) ON DELETE CASCADE,
  member_id         TEXT NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
  latitude          TEXT NOT NULL,
  longitude         TEXT NOT NULL,
  accuracy          REAL,
  heading           REAL,
  speed             REAL,
  recorded_at       TIMESTAMPTZ NOT NULL
);

-- The only two queries that exist: "my trail for the last 24h" and the sweep.
CREATE INDEX IF NOT EXISTS idx_location_history_member_time
  ON location_history(member_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_location_history_recorded
  ON location_history(recorded_at);
