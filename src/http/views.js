/** @typedef {import('../types.js').JobRow} JobRow */
/** @typedef {import('../types.js').RunRow} RunRow */

/** Response shapes. */
export class Views {
  /** @param {number|null} t */
  static iso(t) {
    return t === null ? null : new Date(Number(t)).toISOString();
  }

  /** @param {JobRow} j */
  static job(j) {
    return {
      name: j.name, description: j.description, tags: /** @type {string[]} */ (JSON.parse(j.tags)), enabled: j.enabled === 1,
      schedule: JSON.parse(j.schedule), target: JSON.parse(j.target), targetKey: j.target_key, timeoutMs: Number(j.timeout_ms), retry: JSON.parse(j.retry),
      misfire: j.misfire, overlap: j.overlap, maxConcurrency: Number(j.max_concurrency), minIntervalSec: Number(j.min_interval_sec), jitterSec: Number(j.jitter_sec),
      disableAfterFailures: Number(j.disable_after_failures), consecutiveFailures: Number(j.consecutive_failures), disabledReason: j.disabled_reason,
      nextRunAt: Views.iso(j.next_run_at), lastRunAt: Views.iso(j.last_run_at), lastStatus: j.last_status,
      createdBy: j.created_by, createdAt: Views.iso(j.created_at), updatedAt: Views.iso(j.updated_at),
    };
  }

  /** @param {import('../types.js').PauseState|null} p */
  static pause(p) {
    return p === null ? { paused: false, since: null, by: null, until: null } : { paused: true, since: Views.iso(p.at), by: p.by, until: Views.iso(p.until) };
  }

  /** @param {RunRow} r */
  static run(r) {
    return {
      id: r.public_id, job: r.job_name, trigger: r.trigger, status: r.status, scheduledFor: Views.iso(r.scheduled_for),
      attempt: Number(r.attempt), maxAttempts: Number(r.max_attempts), nextAttemptAt: Views.iso(r.next_attempt_at),
      startedAt: Views.iso(r.started_at), finishedAt: Views.iso(r.finished_at), durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
      httpStatus: r.http_status === null ? null : Number(r.http_status), response: r.response, error: r.error,
      attempts: JSON.parse(r.attempts), createdAt: Views.iso(r.created_at), cancelRequested: Number(r.cancel_requested) === 1,
    };
  }
}
