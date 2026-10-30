CREATE TABLE IF NOT EXISTS profile_jobs (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL REFERENCES profile_revisions(id),
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  finish_token TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profile_jobs_created ON profile_jobs(created_at, id);
CREATE TABLE IF NOT EXISTS profile_job_head (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  job TEXT REFERENCES profile_jobs(id)
);
INSERT OR IGNORE INTO profile_job_head VALUES(1,NULL);
