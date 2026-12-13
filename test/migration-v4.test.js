import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';
import { JobStore } from '../src/store/job-store.js';
import { RunStore } from '../src/store/run-store.js';
import { StateStore } from '../src/store/state-store.js';

/** The schema as released before migration 4 (firing policies, cancel requests, pause-all state). */
class V3Database extends Database {
  static MIGRATIONS = Database.MIGRATIONS.slice(0, 3);
}

test('migration 4: an existing database gains the policy columns, the cancel flag and the state table; old rows read back with defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-mig4-'));
  const path = join(dir, 'scheduler.db');
  try {
    const old = new V3Database(path);
    assert.equal(old.schemaVersion, 3);
    old.prepare("INSERT INTO jobs (name, description, tags, enabled, schedule, target, target_key, timeout_ms, retry, next_run_at, created_by, created_at, updated_at) VALUES ('legacy', '', '[]', 1, '{\"cron\":\"* * * * *\",\"timezone\":\"UTC\"}', '{\"url\":\"https://api.example/x\",\"method\":\"POST\",\"headers\":{}}', NULL, 30000, '{\"max\":3,\"backoffSec\":30}', 1000, 'k', 1, 1)").run();
    old.prepare("INSERT INTO runs (job_name, trigger, status, scheduled_for, attempt, max_attempts, created_at, public_id) VALUES ('legacy', 'manual', 'running', 1, 1, 4, 1, 'run_00000000aaaaaaaaaaaaaaaa')").run();
    old.close();

    const db = new Database(path);
    assert.equal(db.schemaVersion, 4);
    const job = /** @type {import('../src/types.js').JobRow} */ (new JobStore(db).get('legacy'));
    assert.deepEqual([job.misfire, job.overlap, Number(job.max_concurrency), Number(job.min_interval_sec), Number(job.jitter_sec), job.next_base_at, Number(job.disable_after_failures), Number(job.consecutive_failures), job.disabled_reason], ['fire_now', 'skip', 1, 0, 0, null, 0, 0, null]);
    const runs = new RunStore(db);
    const run = /** @type {import('../src/types.js').RunRow} */ (runs.get(1));
    assert.equal(Number(run.cancel_requested), 0);
    assert.equal(runs.requestCancel(1), true, 'a legacy running row can be asked to stop');
    assert.equal(runs.cancelRequested(1), true);
    const state = new StateStore(db);
    assert.equal(state.get('pause'), null);
    state.set('pause', { at: 1, by: 'k', until: null });
    assert.deepEqual(state.get('pause'), { at: 1, by: 'k', until: null });
    assert.equal(state.delete('pause'), true);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
