import { SchedulerError } from '../domain/errors.js';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').JobRow} JobRow */

/** Persistence for jobs and their next-run pointers. */
export class JobStore {
  static COLUMNS = 'name, description, tags, enabled, schedule, target, target_key, timeout_ms, retry, next_run_at, last_run_at, last_status, created_by, created_at, updated_at, misfire, overlap, max_concurrency, min_interval_sec, jitter_sec, next_base_at, disable_after_failures, consecutive_failures, disabled_reason';

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const C = JobStore.COLUMNS;
    this.stmt = {
      insert: db.prepare(`INSERT INTO jobs (${C}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      get: db.prepare(`SELECT ${C} FROM jobs WHERE name = ?`),
      update: db.prepare(`UPDATE jobs SET description = ?, tags = ?, enabled = ?, schedule = ?, target = ?, target_key = ?, timeout_ms = ?, retry = ?, next_run_at = ?, updated_at = ?, misfire = ?, overlap = ?, max_concurrency = ?, min_interval_sec = ?, jitter_sec = ?, next_base_at = ?, disable_after_failures = ?, consecutive_failures = ?, disabled_reason = ? WHERE name = ?`),
      delete: db.prepare(`DELETE FROM jobs WHERE name = ?`),
      due: db.prepare(`SELECT ${C} FROM jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?`),
      setNext: db.prepare(`UPDATE jobs SET next_run_at = ?, next_base_at = ? WHERE name = ?`),
      // A failed run adds to the consecutive count, a success resets it; skipped and cancelled runs leave it alone.
      outcome: db.prepare(`UPDATE jobs SET last_run_at = ?, last_status = ?, consecutive_failures = CASE ? WHEN 'failed' THEN consecutive_failures + 1 WHEN 'succeeded' THEN 0 ELSE consecutive_failures END WHERE name = ? RETURNING consecutive_failures, disable_after_failures, enabled`),
      autoDisable: db.prepare(`UPDATE jobs SET enabled = 0, disabled_reason = 'failures', next_run_at = NULL, next_base_at = NULL, updated_at = ? WHERE name = ? AND enabled = 1`),
      counts: db.prepare(`SELECT COUNT(*) AS total, SUM(enabled) AS enabled, SUM(CASE WHEN enabled = 1 AND next_run_at IS NOT NULL THEN 1 ELSE 0 END) AS scheduled, SUM(CASE WHEN disabled_reason = 'failures' THEN 1 ELSE 0 END) AS auto_disabled FROM jobs`),
      nextDue: db.prepare(`SELECT MIN(next_run_at) AS at FROM jobs WHERE enabled = 1 AND next_run_at IS NOT NULL`),
    };
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.cache = new Map();
  }

  /** @param {JobRow} row */
  insert(row) {
    this.stmt.insert.run(row.name, row.description, row.tags, row.enabled, row.schedule, row.target, row.target_key, row.timeout_ms, row.retry, row.next_run_at, row.last_run_at, row.last_status, row.created_by, row.created_at, row.updated_at, row.misfire, row.overlap, row.max_concurrency, row.min_interval_sec, row.jitter_sec, row.next_base_at, row.disable_after_failures, row.consecutive_failures, row.disabled_reason);
    return row;
  }

  /** @param {string} name */
  get(name) {
    return /** @type {JobRow|undefined} */ (this.stmt.get.get(name));
  }

  /** @param {JobRow} row */
  update(row) {
    this.stmt.update.run(row.description, row.tags, row.enabled, row.schedule, row.target, row.target_key, row.timeout_ms, row.retry, row.next_run_at, row.updated_at, row.misfire, row.overlap, row.max_concurrency, row.min_interval_sec, row.jitter_sec, row.next_base_at, row.disable_after_failures, row.consecutive_failures, row.disabled_reason, row.name);
    return row;
  }

  /** @param {string} name */
  delete(name) {
    return Number(this.stmt.delete.run(name).changes) > 0;
  }

  /**
   * Enabled jobs whose next firing has passed.
   * @param {number} now
   * @param {number} limit
   */
  due(now, limit) {
    return /** @type {JobRow[]} */ (this.stmt.due.all(now, limit));
  }

  /**
   * @param {string} name
   * @param {number|null} nextRunAt  The firing instant, jitter included.
   * @param {number|null} [nextBaseAt]  The schedule's own instant; defaults to `nextRunAt`.
   */
  setNext(name, nextRunAt, nextBaseAt = nextRunAt) {
    this.stmt.setNext.run(nextRunAt, nextBaseAt, name);
  }

  /**
   * Record a terminal outcome. Returns whether the job has now failed often enough in a row to be
   * disabled (`disable_after_failures` reached while still enabled); the caller decides to disable.
   * @param {string} name @param {number} at @param {string} status
   */
  recordOutcome(name, at, status) {
    const r = /** @type {{ consecutive_failures: number, disable_after_failures: number, enabled: number }|undefined} */ (this.stmt.outcome.get(at, status, status, name));
    if (!r) return false;
    const limit = Number(r.disable_after_failures);
    return limit > 0 && Number(r.enabled) === 1 && Number(r.consecutive_failures) >= limit;
  }

  /** Disable a job because it kept failing. Returns false when it was already disabled. @param {string} name @param {number} now */
  autoDisable(name, now) {
    return Number(this.stmt.autoDisable.run(now, name).changes) > 0;
  }

  counts() {
    const r = /** @type {{ total: number, enabled: number|null, scheduled: number, auto_disabled: number|null }} */ (this.stmt.counts.get());
    const n = /** @type {{ at: number|null }} */ (this.stmt.nextDue.get());
    return { total: Number(r.total), enabled: Number(r.enabled ?? 0), scheduled: Number(r.scheduled), autoDisabled: Number(r.auto_disabled ?? 0), nextDueAt: n.at === null ? null : Number(n.at) };
  }

  /**
   * Sorted by name; keyset pagination on the name.
   * @param {{ q?: string, tag?: string, enabled?: boolean }} f
   * @param {{ limit: number, after?: string }} page
   * @returns {JobRow[]}
   */
  list(f, { limit, after }) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const params = [];
    if (f.q !== undefined) { where.push("(name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')"); const like = `%${JobStore.escapeLike(f.q)}%`; params.push(like, like); }
    if (f.tag !== undefined) { where.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)'); params.push(f.tag); }
    if (f.enabled !== undefined) { where.push('enabled = ?'); params.push(f.enabled ? 1 : 0); }
    if (after !== undefined) { where.push('name > ?'); params.push(after); }
    const sql = `SELECT ${JobStore.COLUMNS} FROM jobs${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY name LIMIT ?`;
    let stmt = this.cache.get(sql);
    if (!stmt) { stmt = this.db.prepare(sql); this.cache.set(sql, stmt); }
    return /** @type {JobRow[]} */ (stmt.all(...params, limit));
  }

  /** @param {string} s */
  static escapeLike(s) {
    return s.replace(/[\\%_]/g, (c) => `\\${c}`);
  }

  /** @param {string} name */
  require(name) {
    const row = this.get(name);
    if (!row) throw new SchedulerError('JOB_NOT_FOUND', `job "${name}" not found`);
    return row;
  }
}
