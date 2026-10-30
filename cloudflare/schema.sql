PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS config_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS config_head (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  revision INTEGER REFERENCES config_revisions(id)
);
INSERT OR IGNORE INTO config_head(singleton, revision) VALUES (1, NULL);
CREATE TABLE IF NOT EXISTS control_lease (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO control_lease VALUES (1, '', 0);
CREATE TABLE IF NOT EXISTS control_generation (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  epoch INTEGER NOT NULL CHECK(epoch >= 0 AND epoch <= 9007199254740991)
);
INSERT OR IGNORE INTO control_generation VALUES (1, 0);
CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL REFERENCES config_revisions(id),
  state TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK(json_valid(evidence)),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_head (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  revision INTEGER REFERENCES profile_revisions(id)
);
INSERT OR IGNORE INTO profile_head VALUES(1,NULL);
CREATE TABLE IF NOT EXISTS profile_runs (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL REFERENCES profile_revisions(id),
  state TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK(json_valid(evidence)),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS applied_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  rules_revision INTEGER REFERENCES config_revisions(id),
  profiles_revision INTEGER REFERENCES profile_revisions(id)
);
INSERT OR IGNORE INTO applied_state VALUES(1,NULL,NULL);
