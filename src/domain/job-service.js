import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { HttpCaller } from '../net/http-caller.js';
import { CronExpression } from './cron.js';
import { SchedulerError } from './errors.js';
import { ScheduleRule } from './schedule.js';

/** @typedef {import('../types.js').JobRow} JobRow */
/** @typedef {import('../types.js').RunRow} RunRow */
/** @typedef {import('../types.js').Target} Target */
/** @typedef {import('../types.js').RetryPolicy} RetryPolicy */
/** @typedef {import('../types.js').Schedule} Schedule */

/**
 * @typedef {object} JobInput
 * @property {string} name
 * @property {string} [description]
 * @property {string[]} [tags]
 * @property {boolean} [enabled]
 * @property {unknown} schedule
 * @property {{ url: string, method?: string, headers?: Record<string, string>, body?: unknown }} target
 * @property {string|null} [targetKey]
 * @property {number} [timeoutMs]
 * @property {Partial<RetryPolicy>} [retry]
 * @property {MisfirePolicy} [misfire]
 * @property {OverlapPolicy} [overlap]
 * @property {number} [maxConcurrency]
 * @property {number} [minIntervalSec]
 * @property {number} [jitterSec]
 * @property {number} [disableAfterFailures]
 */

/** @typedef {import('../types.js').MisfirePolicy} MisfirePolicy */
/** @typedef {import('../types.js').OverlapPolicy} OverlapPolicy */
/** @typedef {import('../types.js').PauseState} PauseState */

/**
 * Job lifecycle and validation. Firing (turning a due job into a run) also lives here so the
 * worker and manual triggers share one rule set.
 */
export class JobService {
  static METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  static MAX_HEADERS = 10;
  static DEFAULT_RETRY = /** @type {RetryPolicy} */ ({ max: 3, backoffSec: 30 });
  static DUE_BATCH = 200;
  static MISFIRE = /** @type {readonly MisfirePolicy[]} */ (['fire_now', 'skip', 'catch_up']);
  static OVERLAP = /** @type {readonly OverlapPolicy[]} */ (['skip', 'queue', 'replace']);
  static MAX_CONCURRENCY = 64;
  static MAX_JITTER_SEC = 300;
  static MAX_MIN_INTERVAL_SEC = 86_400 * 7;
  static MAX_PAUSE_MS = 30 * 86_400_000;

  /**
   * @param {object} deps
   * @param {import('../db.js').Database} deps.db
   * @param {import('../store/job-store.js').JobStore} deps.jobs
   * @param {import('../store/run-store.js').RunStore} deps.runs
   * @param {import('../store/state-store.js').StateStore} deps.state
   * @param {import('@atc-web/atc-service-core/http').NetGuard} deps.guard
   * @param {ScheduleRule} deps.schedule
   * @param {{ targetKeys: Map<string, import('../types.js').TargetKey>, defaultTimeoutMs: number, maxTimeoutMs: number, maxRetries: number, maxBackoffSec: number, maxBodyBytes: number, misfireThresholdMs: number, maxCatchUp: number, defaultDisableAfterFailures: number }} deps.options
   * @param {() => number} [deps.now]
   * @param {() => number} [deps.random] Draw in [0, 1) for firing jitter; injected so tests stay deterministic.
   */
  constructor({ db, jobs, runs, state, guard, schedule, options, now = Date.now, random = Math.random }) {
    this.now = now;
    this.random = random;
    this.db = db;
    this.jobs = jobs;
    this.runs = runs;
    this.state = state;
    this.guard = guard;
    this.schedule = schedule;
    this.options = options;
  }

  /**
   * @param {JobInput} input
   * @param {string} actor
   * @param {number} [now]
   */
  create(input, actor, now = this.now()) {
    if (this.jobs.get(input.name)) throw new SchedulerError('JOB_EXISTS', `job "${input.name}" already exists`);
    const schedule = this.schedule.normalize(input.schedule, now);
    const enabled = input.enabled !== false;
    const jitterSec = JobService.#bounded('jitterSec', input.jitterSec, 0, 0, JobService.MAX_JITTER_SEC);
    const next = enabled ? this.#nextFiring(schedule, now, null, 0, jitterSec) : { at: null, base: null };
    const target = this.#target(input.target);
    /** @type {JobRow} */
    const row = {
      name: input.name,
      description: input.description ?? '',
      tags: JobService.#tags(input.tags),
      enabled: enabled ? 1 : 0,
      schedule: JSON.stringify(schedule),
      target: JSON.stringify(target),
      target_key: this.#targetKey(input.targetKey, target.url),
      timeout_ms: this.#timeout(input.timeoutMs),
      retry: JSON.stringify(this.#retry(input.retry)),
      next_run_at: next.at,
      next_base_at: next.base,
      last_run_at: null,
      last_status: null,
      created_by: actor,
      created_at: now,
      updated_at: now,
      misfire: JobService.#oneOf('misfire', input.misfire, JobService.MISFIRE, 'fire_now'),
      overlap: JobService.#oneOf('overlap', input.overlap, JobService.OVERLAP, 'skip'),
      max_concurrency: JobService.#bounded('maxConcurrency', input.maxConcurrency, 1, 1, JobService.MAX_CONCURRENCY),
      min_interval_sec: JobService.#bounded('minIntervalSec', input.minIntervalSec, 0, 0, JobService.MAX_MIN_INTERVAL_SEC),
      jitter_sec: jitterSec,
      disable_after_failures: JobService.#bounded('disableAfterFailures', input.disableAfterFailures, this.options.defaultDisableAfterFailures, 0, 1_000),
      consecutive_failures: 0,
      disabled_reason: null,
    };
    return this.jobs.insert(row);
  }

  /** @param {string} name */
  get(name) {
    return this.jobs.require(name);
  }

  /**
   * @param {{ q?: string, tag?: string, enabled?: boolean }} filter
   * @param {{ limit: number, cursor?: string }} page
   */
  list(filter, { limit, cursor }) {
    const after = cursor === undefined ? undefined : Cursor.decode(cursor, JobService.#isJobCursor).name;
    const rows = this.jobs.list(filter, { limit: limit + 1, after });
    return Page.of(rows, limit, (last) => ({ name: last.name }));
  }

  /**
   * Shape of the job list's opaque cursor: `{ name }` of the last job on the page.
   * @param {Record<string, unknown>} p
   * @returns {p is { name: string }}
   */
  static #isJobCursor(p) {
    return typeof p.name === 'string' && p.name.length <= 80 && /^[a-z0-9]+([.\-_][a-z0-9]+)*$/.test(p.name);
  }

  /**
   * Partial update. Changing the schedule, the spacing or the jitter, or enabling, recomputes the
   * next firing, except one whose instant has already passed and that still waits to run; a disabled job keeps no next firing. Enabling a job that disabled itself clears
   * `disabledReason` and the failure count.
   * @param {string} name
   * @param {Partial<Omit<JobInput, 'name'>>} patch
   * @param {number} [now]
   */
  update(name, patch, now = this.now()) {
    const row = this.jobs.require(name);
    /** @type {Schedule} */
    let schedule = JSON.parse(row.schedule);
    let firingChanged = false;
    if (patch.schedule !== undefined) { schedule = this.schedule.normalize(patch.schedule, now); firingChanged = JSON.stringify(schedule) !== row.schedule; }
    const scheduleChanged = firingChanged;
    const jitterSec = patch.jitterSec === undefined ? Number(row.jitter_sec) : JobService.#bounded('jitterSec', patch.jitterSec, 0, 0, JobService.MAX_JITTER_SEC);
    const minIntervalSec = patch.minIntervalSec === undefined ? Number(row.min_interval_sec) : JobService.#bounded('minIntervalSec', patch.minIntervalSec, 0, 0, JobService.MAX_MIN_INTERVAL_SEC);
    if (jitterSec !== Number(row.jitter_sec) || minIntervalSec !== Number(row.min_interval_sec)) firingChanged = true;
    const enabled = patch.enabled ?? row.enabled === 1;
    const enabling = enabled && row.enabled === 0;
    // A firing whose instant has passed but that waits for its jitter or the worker is still owed.
    const owed = !scheduleChanged && row.next_base_at !== null && Number(row.next_base_at) <= now;
    const target = patch.target === undefined ? /** @type {Target} */ (JSON.parse(row.target)) : this.#target(patch.target);
    const targetKey = patch.target === undefined && patch.targetKey === undefined ? row.target_key : this.#targetKey(patch.targetKey === undefined ? row.target_key : patch.targetKey, target.url);
    const next = !enabled ? { at: null, base: null } : enabling || (firingChanged && !owed) ? this.#nextFiring(schedule, now, null, 0, jitterSec) : { at: row.next_run_at, base: row.next_base_at };
    return this.jobs.update({
      ...row,
      description: patch.description ?? row.description,
      tags: patch.tags === undefined ? row.tags : JobService.#tags(patch.tags),
      enabled: enabled ? 1 : 0,
      schedule: JSON.stringify(schedule),
      target: patch.target === undefined ? row.target : JSON.stringify(target),
      target_key: targetKey,
      timeout_ms: patch.timeoutMs === undefined ? row.timeout_ms : this.#timeout(patch.timeoutMs),
      retry: patch.retry === undefined ? row.retry : JSON.stringify(this.#retry(patch.retry)),
      next_run_at: next.at,
      next_base_at: next.base,
      updated_at: now,
      misfire: patch.misfire === undefined ? row.misfire : JobService.#oneOf('misfire', patch.misfire, JobService.MISFIRE, 'fire_now'),
      overlap: patch.overlap === undefined ? row.overlap : JobService.#oneOf('overlap', patch.overlap, JobService.OVERLAP, 'skip'),
      max_concurrency: patch.maxConcurrency === undefined ? row.max_concurrency : JobService.#bounded('maxConcurrency', patch.maxConcurrency, 1, 1, JobService.MAX_CONCURRENCY),
      min_interval_sec: minIntervalSec,
      jitter_sec: jitterSec,
      disable_after_failures: patch.disableAfterFailures === undefined ? row.disable_after_failures : JobService.#bounded('disableAfterFailures', patch.disableAfterFailures, 0, 0, 1_000),
      consecutive_failures: enabling ? 0 : row.consecutive_failures,
      disabled_reason: enabled ? null : row.disabled_reason,
    });
  }

  /** Deletes the job and, by cascade, its runs. @param {string} name */
  remove(name) {
    if (!this.jobs.delete(name)) throw new SchedulerError('JOB_NOT_FOUND', `job "${name}" not found`);
  }

  /**
   * Queue a run now, regardless of the schedule, the enabled bit or the pause. The job's overlap
   * policy applies: `skip` refuses while a run is active (`409 RUN_ACTIVE`), `queue` queues behind
   * it, `replace` cancels it first.
   * @param {string} name
   * @param {number} [now]
   */
  trigger(name, now = this.now()) {
    const job = this.jobs.require(name);
    return this.db.transaction(() => {
      const run = this.#enqueue(job, 'manual', now, now);
      if (run.status === 'skipped') throw new SchedulerError('RUN_ACTIVE', `job "${name}" already has a queued or running run`);
      return run;
    });
  }

  /**
   * Turn one due job into runs and advance its pointer. Returns an empty list when the job was
   * changed between being read and being fired (disabled, deleted, rescheduled or already fired).
   *
   * A firing more than `MISFIRE_THRESHOLD_MS` past its time (the worker was down or paused) is a
   * misfire and follows the job's `misfire` policy: `fire_now` fires once now, `skip` records one
   * `skipped` run and moves on, `catch_up` queues one run per missed occurrence up to `MAX_CATCH_UP`
   * (the rest are dropped, which the first run's error text says). Catch-up runs always queue:
   * they are the backlog, and `maxConcurrency` paces them. Every other firing follows the `overlap`
   * policy: `skip` records a `skipped` run while the previous one is active, `queue` queues behind
   * it, `replace` cancels queued runs and asks the running one to stop, then queues.
   * @param {JobRow} job
   * @param {number} now
   * @returns {RunRow[]}
   */
  fire(job, now) {
    return this.db.transaction(() => {
      const fresh = this.jobs.get(job.name);
      if (!fresh || fresh.enabled !== 1 || fresh.next_run_at !== job.next_run_at) return [];
      /** @type {Schedule} */
      const schedule = JSON.parse(job.schedule);
      const scheduledFor = Number(job.next_run_at);
      const base = job.next_base_at === null ? scheduledFor : Number(job.next_base_at);
      const late = now - scheduledFor > this.options.misfireThresholdMs;
      /** @type {RunRow[]} */
      const runs = [];
      let lastBase = base;
      if (late && job.misfire === 'skip') {
        runs.push(this.#record(job, 'schedule', scheduledFor, `misfire: skipped, ${Math.round((now - scheduledFor) / 1000)} s late`, now));
      } else if (late && job.misfire === 'catch_up') {
        /** @type {number[]} */
        const kept = [];
        // One look past the last kept occurrence says whether any is dropped; how many is not worth a walk over the whole outage.
        let t = /** @type {number|null} */ (base);
        for (; t !== null && t <= now && kept.length < this.options.maxCatchUp; t = ScheduleRule.next(schedule, t)) kept.push(t);
        lastBase = kept[kept.length - 1];
        const note = t !== null && t <= now ? `misfire: more than ${kept.length} occurrences missed, those after ${new Date(lastBase).toISOString()} dropped (MAX_CATCH_UP)` : null;
        kept.forEach((at, i) => runs.push(this.#queue(job, 'schedule', at, now, i === 0 ? note : null)));
      } else {
        runs.push(this.#enqueue(job, 'schedule', scheduledFor, now));
      }
      const next = this.#nextFiring(schedule, now, lastBase, Number(job.min_interval_sec), Number(job.jitter_sec));
      this.jobs.setNext(job.name, next.at, next.base);
      return runs;
    });
  }

  /**
   * One firing under the job's overlap policy.
   * @param {JobRow} job @param {'schedule'|'manual'} trigger @param {number} scheduledFor @param {number} now
   */
  #enqueue(job, trigger, scheduledFor, now) {
    if (job.overlap === 'replace') {
      const { cancelled, aborting } = this.runs.replaceActive(job.name, 'replaced by a newer firing', now);
      return this.#queue(job, trigger, scheduledFor, now, cancelled || aborting ? `replaced ${cancelled} queued and ${aborting} running run(s)` : null);
    }
    if (job.overlap === 'skip' && this.runs.hasActive(job.name)) return this.#record(job, trigger, scheduledFor, 'previous run still active', now);
    return this.#queue(job, trigger, scheduledFor, now, null);
  }

  /** @param {JobRow} job @param {'schedule'|'manual'} trigger @param {number} scheduledFor @param {number} now @param {string|null} note */
  #queue(job, trigger, scheduledFor, now, note) {
    return this.runs.insert({ jobName: job.name, trigger, status: 'pending', scheduledFor, maxAttempts: JobService.maxAttempts(job), nextAttemptAt: now, error: note }, now);
  }

  /** A firing that produced no call: recorded as `skipped` with the reason. @param {JobRow} job @param {'schedule'|'manual'} trigger @param {number} scheduledFor @param {string} why @param {number} now */
  #record(job, trigger, scheduledFor, why, now) {
    const run = this.runs.insert({ jobName: job.name, trigger, status: 'skipped', scheduledFor, maxAttempts: JobService.maxAttempts(job), nextAttemptAt: null, error: why }, now);
    this.jobs.recordOutcome(job.name, now, 'skipped');
    return run;
  }

  /**
   * The next firing after `after`: the schedule's own instant, pushed past `lastBase + minIntervalSec`
   * when the job wants spacing, plus a random delay of up to `jitterSec`, but never more than half the
   * way to the occurrence after it: a delay past that one would swallow it. Both instants are returned;
   * the base is what the following occurrence is computed from.
   * @param {Schedule} schedule @param {number} after @param {number|null} lastBase @param {number} minIntervalSec @param {number} jitterSec
   * @returns {{ at: number|null, base: number|null }}
   */
  #nextFiring(schedule, after, lastBase, minIntervalSec, jitterSec) {
    const floor = lastBase === null || minIntervalSec === 0 ? after : Math.max(after, lastBase + minIntervalSec * 1000 - 1);
    const base = ScheduleRule.next(schedule, floor);
    if (base === null) return { at: null, base: null };
    if (jitterSec === 0) return { at: base, base };
    const following = ScheduleRule.next(schedule, base + Math.max(0, minIntervalSec * 1000 - 1));
    const room = following === null ? Infinity : (following - base) / 2;
    return { at: base + Math.floor(this.random() * Math.min(jitterSec * 1000, room)), base };
  }

  /**
   * Fire every job whose next run has passed. The pointer only ever holds the next instant, so
   * firings missed while the process was down are one misfire, handled per job (see {@link fire}).
   * @param {number} now
   * @param {(job: JobRow, err: unknown) => void} [onError] Called per job whose firing threw; the
   *   default rethrows (callers without a logger). The worker logs and goes on.
   */
  fireDue(now, onError = (/** @type {JobRow} */ _job, /** @type {unknown} */ err) => { throw err; }) {
    const due = this.jobs.due(now, JobService.DUE_BATCH);
    /** @type {RunRow[]} */
    const fired = [];
    for (const job of due) {
      // One job's failure (a busy database, a corrupt row) must not stop every other due job this pass.
      try {
        fired.push(...this.fire(job, now));
      } catch (err) {
        onError(job, err);
      }
    }
    return fired;
  }

  // ---- pause-all

  /**
   * Stop every scheduled firing and every claim until resumed (or until `until`). In-flight calls
   * finish; manual triggers still queue and wait. On resume, late jobs follow their misfire policy.
   * @param {{ until?: string }} input @param {string} actor @param {number} [now]
   * @returns {PauseState}
   */
  pause(input, actor, now = this.now()) {
    /** @type {number|null} */
    let until = null;
    if (input.until !== undefined) {
      until = Date.parse(input.until);
      if (Number.isNaN(until) || !/(Z|[+-]\d{2}:?\d{2})$/.test(input.until)) throw new SchedulerError('INVALID_PAUSE', 'until must be an ISO 8601 date-time with a UTC designator or offset');
      if (until <= now) throw new SchedulerError('INVALID_PAUSE', 'until must be in the future');
      if (until - now > JobService.MAX_PAUSE_MS) throw new SchedulerError('INVALID_PAUSE', 'until may be at most 30 days ahead; pause without until for longer');
    }
    /** @type {PauseState} */
    const state = { at: now, by: actor, until };
    this.state.set('pause', state);
    return state;
  }

  /** Lift the pause. Returns the state that was lifted, or null when nothing was paused. @param {number} [now] */
  resume(now = this.now()) {
    const current = this.pauseState(now);
    this.state.delete('pause');
    return current;
  }

  /** The active pause, or null (a pause whose `until` has passed counts as over). @param {number} [now] */
  pauseState(now = this.now()) {
    const s = /** @type {PauseState|null} */ (this.state.get('pause'));
    if (s === null) return null;
    if (s.until !== null && s.until <= now) { this.state.delete('pause'); return null; }
    return s;
  }

  /** @param {number} [now] */
  isPaused(now = this.now()) {
    return this.pauseState(now) !== null;
  }

  /** @param {number} id */
  run(id) {
    const row = this.runs.get(id);
    if (!row) throw new SchedulerError('RUN_NOT_FOUND', `run ${id} not found`);
    return row;
  }

  /**
   * Cancel a run. Queued and retrying runs end `cancelled` at once; a running one is asked to stop
   * (`cancelRequested`), and the worker that owns it aborts the HTTP call and records `cancelled`
   * (in the same process at once, from another process at its next pass, `POLL_MS`). Finished runs are refused.
   * @param {number} id
   * @param {number} [now]
   */
  cancelRun(id, now = this.now()) {
    const row = this.run(id);
    const done = this.runs.cancel(id, 'cancelled by operator', now) || this.runs.requestCancel(id);
    if (!done) throw new SchedulerError('RUN_NOT_CANCELLABLE', `run ${id} is ${row.status}; only pending, retrying and running runs can be cancelled`);
    return /** @type {RunRow} */ (this.runs.get(id));
  }

  /**
   * @param {string} cron
   * @param {string|undefined} timezone
   * @param {number} count
   * @param {number} [now]
   */
  preview(cron, timezone, count, now = this.now()) {
    const s = /** @type {{ cron: string, timezone: string }} */ (this.schedule.normalize({ cron, timezone }, now));
    return { cron: s.cron, timezone: s.timezone, next: new CronExpression(s.cron).upcoming(now, s.timezone, count) };
  }

  /** @param {JobRow} job */
  static maxAttempts(job) {
    return /** @type {RetryPolicy} */ (JSON.parse(job.retry)).max + 1;
  }

  /**
   * Delay before the retry that follows attempt number `attempt` (1-based): `backoffSec × 2^(n-1)`,
   * capped, then spread by ±{@link JITTER} of itself when a `random` draw is given so that many runs
   * failing together do not retry in one burst (a draw of 0.5 is the exact delay).
   * @param {RetryPolicy} retry
   * @param {number} attempt
   * @param {number} maxBackoffSec
   * @param {number} [random] A draw in [0, 1); omitted = no jitter (deterministic).
   */
  static backoffMs(retry, attempt, maxBackoffSec, random) {
    const base = Math.min(retry.backoffSec * 2 ** (attempt - 1), maxBackoffSec) * 1000;
    return random === undefined ? base : Math.round(base * (1 + JobService.JITTER * (2 * random - 1)));
  }

  /** Fraction of a backoff spread as jitter, each way. */
  static JITTER = 0.2;

  /**
   * @template {string} T
   * @param {string} field @param {unknown} value @param {readonly T[]} allowed @param {T} fallback
   * @returns {T}
   */
  static #oneOf(field, value, allowed, fallback) {
    if (value === undefined) return fallback;
    if (!allowed.includes(/** @type {T} */ (value))) throw new SchedulerError('INVALID_POLICY', `${field} must be one of ${allowed.join(', ')}`);
    return /** @type {T} */ (value);
  }

  /** @param {string} field @param {unknown} value @param {number} fallback @param {number} min @param {number} max */
  static #bounded(field, value, fallback, min, max) {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new SchedulerError('INVALID_POLICY', `${field} must be an integer between ${min} and ${max}`);
    return value;
  }

  /**
   * @param {JobInput['target']} t
   * @returns {Target}
   */
  #target(t) {
    const method = /** @type {Target['method']} */ ((t.method ?? 'POST').toUpperCase());
    if (!JobService.METHODS.has(method)) throw new SchedulerError('INVALID_TARGET', `method must be one of ${[...JobService.METHODS].join(', ')}`);
    try {
      this.guard.check(t.url);
    } catch (err) {
      throw new SchedulerError('INVALID_TARGET', /** @type {Error} */ (err).message);
    }
    /** @type {Record<string, string>} */
    const headers = {};
    for (const [name, value] of Object.entries(t.headers ?? {})) {
      const lower = name.toLowerCase();
      if (!/^x-[a-z0-9-]{1,60}$/.test(lower) || lower.startsWith('x-scheduler-')) throw new SchedulerError('INVALID_TARGET', `header "${name}" is not allowed; only custom X-* headers can be set (use targetKey for Authorization)`);
      if (typeof value !== 'string' || value.length > 1024 || !/^[\x20-\x7e]*$/.test(value)) throw new SchedulerError('INVALID_TARGET', `header "${name}" must be printable ASCII up to 1024 characters`);
      headers[lower] = value;
    }
    if (Object.keys(headers).length > JobService.MAX_HEADERS) throw new SchedulerError('INVALID_TARGET', `at most ${JobService.MAX_HEADERS} headers`);
    if (t.body !== undefined && (method === 'GET' || method === 'DELETE')) throw new SchedulerError('INVALID_TARGET', `${method} requests cannot carry a body`);
    if (t.body !== undefined) {
      const bytes = Buffer.byteLength(JSON.stringify(t.body));
      if (bytes > this.options.maxBodyBytes) throw new SchedulerError('BODY_TOO_LARGE', `body is ${bytes} bytes, limit ${this.options.maxBodyBytes}`);
    }
    return { url: t.url, method, headers, ...(t.body === undefined ? {} : { body: t.body }) };
  }

  /** @param {string|null|undefined} key @param {string} url where the job sends it */
  #targetKey(key, url) {
    if (key === undefined || key === null || key === '') return null;
    const known = this.options.targetKeys.get(key);
    if (!known) throw new SchedulerError('UNKNOWN_TARGET_KEY', `target key "${key}" is not configured (TARGET_KEYS)`);
    if (!HttpCaller.allows(known, url)) throw new SchedulerError('TARGET_KEY_MISMATCH', `target key "${key}" may only be sent to ${known.origins.join(', ')} (TARGET_KEYS)`);
    return key;
  }

  /** @param {number|undefined} ms */
  #timeout(ms) {
    if (ms === undefined) return this.options.defaultTimeoutMs;
    if (ms < 1000 || ms > this.options.maxTimeoutMs) throw new SchedulerError('INVALID_TARGET', `timeoutMs must be between 1000 and ${this.options.maxTimeoutMs}`);
    return ms;
  }

  /** @param {Partial<RetryPolicy>|undefined} r @returns {RetryPolicy} */
  #retry(r) {
    const policy = { ...JobService.DEFAULT_RETRY, ...r };
    if (policy.max < 0 || policy.max > this.options.maxRetries) throw new SchedulerError('INVALID_TARGET', `retry.max must be between 0 and ${this.options.maxRetries}`);
    if (policy.backoffSec < 1 || policy.backoffSec > this.options.maxBackoffSec) throw new SchedulerError('INVALID_TARGET', `retry.backoffSec must be between 1 and ${this.options.maxBackoffSec}`);
    return policy;
  }

  /** @param {string[]|undefined} tags */
  static #tags(tags) {
    return JSON.stringify([...new Set((tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].sort());
  }
}
