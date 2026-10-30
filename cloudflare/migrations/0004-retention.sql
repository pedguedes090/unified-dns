CREATE INDEX IF NOT EXISTS sync_runs_created ON sync_runs(created_at,id);
CREATE INDEX IF NOT EXISTS sync_runs_revision ON sync_runs(revision);
CREATE INDEX IF NOT EXISTS profile_runs_created ON profile_runs(created_at,id);
CREATE INDEX IF NOT EXISTS profile_runs_revision ON profile_runs(revision);
CREATE INDEX IF NOT EXISTS profile_jobs_revision ON profile_jobs(revision);
