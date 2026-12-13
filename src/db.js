import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE jobs (
      name        TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      tags        TEXT NOT NULL DEFAULT '[]',
      enabled     INTEGER NOT NULL DEFAULT 1,
      schedule    TEXT NOT NULL,
      target      TEXT NOT NULL,
      target_key  TEXT,
      timeout_ms  INTEGER NOT NULL,
      retry       TEXT NOT NULL,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT,
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX jobs_due ON jobs (next_run_at) WHERE enabled = 1 AND next_run_at IS NOT NULL;

    CREATE TABLE runs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      job_name        TEXT NOT NULL REFERENCES jobs(name) ON DELETE CASCADE,
      trigger         TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
      status          TEXT NOT NULL CHECK (status IN ('pending', 'running', 'retrying', 'succeeded', 'failed', 'skipped', 'cancelled')),
      scheduled_for   INTEGER NOT NULL,
      attempt         INTEGER NOT NULL DEFAULT 0,
      max_attempts    INTEGER NOT NULL,
      next_attempt_at INTEGER,
      started_at      INTEGER,
      finished_at     INTEGER,
      duration_ms     INTEGER,
      http_status     INTEGER,
      response        TEXT,
      error           TEXT,
      attempts        TEXT NOT NULL DEFAULT '[]',
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX runs_job ON runs (job_name, id DESC);
    CREATE INDEX runs_due ON runs (next_attempt_at) WHERE status IN ('pending', 'retrying');
    CREATE INDEX runs_active ON runs (job_name) WHERE status IN ('pending', 'running', 'retrying');
    CREATE INDEX runs_status ON runs (status, id DESC);
    CREATE INDEX runs_created ON runs (created_at);
    `,
    `
    -- Stage 6: lease ownership. owner_token is the fencing token — a fresh random value per claim,
    -- never reused, so a write guarded by "WHERE owner_token = ?" can only ever succeed for whoever
    -- currently holds the lease. lease_until is renewed by the heartbeat while a call is in flight;
    -- NULL for every pre-migration 'running' row (there is no legacy lease to compare against, so
    -- the reclaim query below treats a NULL lease as already expired).
    ALTER TABLE runs ADD COLUMN owner_token TEXT;
    ALTER TABLE runs ADD COLUMN lease_until INTEGER;
    CREATE INDEX runs_lease ON runs (lease_until) WHERE status = 'running';

    -- One row per live worker process (API-only processes have none of their own). Written on a
    -- timer by any process running a Worker loop; read by an API-only process's /ready and /stats
    -- in place of the in-process Worker object it doesn't have.
    CREATE TABLE worker_heartbeat (
      instance TEXT PRIMARY KEY,
      seen_at  INTEGER NOT NULL
    );
    `,
    `
    -- Public run ids in the platform's one format (run_<time><random>); the integer id stays the
    -- internal key, the list cursor and the fencing target. Existing rows get a time part of zeros.
    ALTER TABLE runs ADD COLUMN public_id TEXT;
    UPDATE runs SET public_id = 'run_00000000' || lower(hex(randomblob(8))) WHERE public_id IS NULL;
    CREATE UNIQUE INDEX runs_public_id ON runs (public_id);
    `,
    `
    -- Firing policies per job: what happens when a firing is late (misfire), when the previous run is
    -- still active (overlap), how many runs may execute at once, the minimum spacing between firings
    -- and a random delay added to each firing. next_base_at is the firing instant before jitter, so
    -- the following occurrence is computed from the schedule, not from the delayed time.
    ALTER TABLE jobs ADD COLUMN misfire TEXT NOT NULL DEFAULT 'fire_now';
    ALTER TABLE jobs ADD COLUMN overlap TEXT NOT NULL DEFAULT 'skip';
    ALTER TABLE jobs ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE jobs ADD COLUMN min_interval_sec INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE jobs ADD COLUMN jitter_sec INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE jobs ADD COLUMN next_base_at INTEGER;
    -- Auto-disable: after this many consecutive failed runs (0 = never) the job is disabled with
    -- disabled_reason 'failures'; enabling it again clears both.
    ALTER TABLE jobs ADD COLUMN disable_after_failures INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE jobs ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE jobs ADD COLUMN disabled_reason TEXT;
    -- An operator's cancel of a running run is a request the owning worker sees on its next
    -- heartbeat (it may live in another process) and answers by aborting the HTTP call.
    ALTER TABLE runs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0;
    -- Service-wide switches shared by every process: the pause-all state lives here.
    CREATE TABLE scheduler_state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    `,
  ];
}
