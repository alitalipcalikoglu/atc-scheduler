import { setTimeout as sleep } from 'node:timers/promises';
import { EventPublisher } from '@atc-web/atc-service-core/events';
import { JobService } from './domain/job-service.js';

/** @typedef {import('./types.js').RunRow} RunRow */
/** @typedef {import('./types.js').Attempt} Attempt */
/** @typedef {import('./types.js').FinishOutcome} FinishOutcome */
/** @typedef {import('./types.js').MinimalLogger} MinimalLogger */

/**
 * Background loop: fires due jobs into runs, claims due runs up to the concurrency limit, calls
 * the targets and records outcomes with retry scheduling. Also reclaims runs whose lease expired
 * (a previous process's crash, or this process's own hung call) and purges old history.
 *
 * Lease ownership: `claim()` (`store/run-store.js`) hands each run a fresh `owner_token` and a
 * `lease_until`. While a call is in flight, `#startHeartbeat` renews `lease_until` every
 * `heartbeatMs` — well inside `leaseMs`, so a normal call, however long, never loses its lease on
 * its own. Every write that ends an attempt (`finish`) is guarded by that same `owner_token`, so a
 * worker that hung long enough to be reclaimed by someone else can never overwrite the row when it
 * eventually returns: its `finish` call simply matches zero rows and is discarded (logged, not
 * thrown) rather than committed. Heartbeat failure is the same story one step earlier — it detects
 * the lost lease proactively, before the call even finishes, but it is not the only thing standing
 * between a stale worker and a bad write; `finish`'s own guard is.
 */
export class Worker {
  static MAINTENANCE_INTERVAL_MS = 60_000;

  /**
   * @param {object} deps
   * @param {JobService} deps.service
   * @param {import('./store/job-store.js').JobStore} deps.jobs
   * @param {import('./store/run-store.js').RunStore} deps.runs
   * @param {import('./store/heartbeat-store.js').HeartbeatStore} deps.presence
   * @param {import('./net/http-caller.js').HttpCaller} deps.caller
   * @param {MinimalLogger} deps.log
   * @param {{ concurrency: number, pollMs: number, retentionDays: number, maxBackoffSec: number, leaseMs: number, heartbeatMs: number, drainMs: number }} deps.options
   * @param {EventPublisher} [deps.publisher]
   * @param {() => number} [deps.now]
   * @param {() => number} [deps.random] Jitter source, `Math.random` by default.
   */
  constructor({ service, jobs, runs, presence, caller, log, options, publisher = new EventPublisher({ source: 'atc-scheduler', target: null }), now = Date.now, random = Math.random }) {
    /** Draw in [0, 1) for retry jitter; injected so tests stay deterministic. */
    this.random = random;
    this.service = service;
    this.jobs = jobs;
    this.runs = runs;
    this.presence = presence;
    this.caller = caller;
    this.log = log;
    this.options = options;
    this.publisher = publisher;
    this.now = now;
    this.running = false;
    /**
     * Guards claiming/firing specifically, so shutdown can stop taking new work before it starts
     * draining. Defaults true (not gated behind `start()`) so `tick()` — the single-pass helper
     * tests drive directly, without ever calling `start()` — claims normally.
     */
    this.claiming = true;
    /** @type {Promise<void>|null} */
    this.loop = null;
    this.abort = new AbortController();
    /** @type {Set<Promise<void>>} */
    this.inFlight = new Set();
    this.lastMaintenance = 0;
    this.counters = { succeeded: 0, failed: 0, retried: 0, skipped: 0, cancelled: 0, autoDisabled: 0 };
    /** One controller per in-flight run, so an operator's cancel can abort the call. @type {Map<number, AbortController>} */
    this.controllers = new Map();
  }

  /**
   * Abort the HTTP call of a run this process is executing (the API calls it right after marking
   * the run `cancel_requested`, so an in-process cancel does not wait for the next pass).
   * Returns false when the run is not in flight here; the process that owns it finds the request at its next pass.
   * @param {number} id
   */
  abortRun(id) {
    const c = this.controllers.get(id);
    if (!c) return false;
    c.abort();
    return true;
  }

  /** Abort the calls whose runs were asked to stop: by a firing under `overlap: replace`, or by a process that has no hold on the call. */
  #answerCancels() {
    for (const [id, control] of this.controllers) if (!control.signal.aborted && this.runs.cancelRequested(id)) control.abort();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.claiming = true;
    this.abort = new AbortController();
    this.recover();
    this.lastMaintenance = this.now();
    this.loop = this.#run();
    this.log.info({ concurrency: this.options.concurrency, pollMs: this.options.pollMs, leaseMs: this.options.leaseMs, heartbeatMs: this.options.heartbeatMs }, 'worker started');
  }

  /** Stop claiming and firing new work; in-flight calls keep running until {@link stop} drains them. */
  stopClaiming() {
    this.claiming = false;
  }

  /**
   * Stop claiming (if not already) and wait for in-flight calls to finish, bounded by
   * `options.drainMs` (Stage 6.1) — under ordinary operation every in-flight call already has its
   * own real timeout (`timeoutMs`, capped by `MAX_TIMEOUT_MS`), so the drain finishes well within
   * `drainMs`. If it doesn't (a call somehow bypassed its own timeout), this stops waiting and
   * logs loudly rather than hanging the whole shutdown sequence forever.
   */
  async stop() {
    if (!this.running) return;
    this.running = false;
    this.claiming = false;
    this.abort.abort();
    await this.loop;
    // The losing side of this race must be cancelled explicitly: node:timers/promises' sleep()
    // otherwise keeps its timer alive for the full drainMs even after in-flight draining already
    // won the race — harmless in production (process.exit() doesn't wait on pending timers) but it
    // visibly hangs anything that inspects the event loop (tests included) for up to drainMs.
    const drainAbort = new AbortController();
    const outcome = await Promise.race([
      Promise.allSettled(this.inFlight).then(() => /** @type {const} */ ('drained')),
      sleep(this.options.drainMs, undefined, { signal: drainAbort.signal }).then(() => /** @type {const} */ ('timed-out')).catch(() => /** @type {const} */ ('timed-out')),
    ]);
    drainAbort.abort();
    if (outcome === 'timed-out') this.log.error({ inFlight: this.inFlight.size, drainMs: this.options.drainMs }, 'drain timed out; continuing shutdown with runs still in flight');
    this.loop = null;
    this.log.info('worker stopped');
  }

  /**
   * Runs left `running` by a crash count as a failed attempt; they retry or fail by the job's
   * policy. Called once at startup — every `running` row at that point is necessarily from a
   * previous life of this same process (nothing this process claimed can be older than itself) —
   * and also reachable, with a different label, from the in-loop stale sweep (`#reclaimStale`).
   */
  recover() {
    const recovered = this.#reclaim('interrupted by restart');
    if (recovered.length) this.log.warn({ n: recovered.length }, 'recovered runs interrupted by a previous process');
  }

  /**
   * One pass: fire due jobs, claim due runs into free slots. Awaits the calls it started, so tests
   * see final state; the loop itself does not wait.
   * @param {number} [now]
   */
  async tick(now = this.now()) {
    this.#pass(now);
    await Promise.allSettled([...this.inFlight]);
  }

  /** @param {number} now */
  #pass(now) {
    this.presence.beat(now);
    this.#reclaimStale();
    this.#maintenance(now);
    this.#answerCancels();
    if (!this.claiming) return 0;
    // Paused: nothing fires and nothing new is claimed; in-flight calls finish. Due jobs pile up
    // behind their pointer and follow their misfire policy once the pause is lifted.
    if (this.service.isPaused(now)) return 0;
    const fired = this.service.fireDue(now, (job, err) => this.log.error({ err, job: job.name }, 'firing failed; the job stays due and is retried next pass'));
    for (const run of fired) {
      if (run.status === 'skipped') { this.counters.skipped++; this.log.warn({ job: run.job_name, run: run.id, reason: run.error }, 'firing skipped'); }
      else if (run.error) this.log.warn({ job: run.job_name, run: run.id, note: run.error }, 'firing queued with a note');
    }
    if (fired.length) this.#answerCancels();
    const free = this.options.concurrency - this.inFlight.size;
    if (free <= 0) return 0;
    const claimed = this.runs.claim(now, free, this.options.leaseMs);
    for (const run of claimed) {
      // A failure after the call (a busy database while recording the outcome) is logged here and
      // never escapes: an unhandled rejection would take the whole process down through Lifecycle.
      // The run keeps its lease and is reclaimed as "lease expired" once it runs out.
      const p = this.#execute(run)
        .catch((err) => this.log.error({ err, job: run.job_name, run: run.id }, 'run outcome could not be recorded; the lease will expire and the run be reclaimed'))
        .finally(() => this.inFlight.delete(p));
      this.inFlight.add(p);
    }
    return claimed.length;
  }

  async #run() {
    while (this.running) {
      try {
        this.#pass(this.now());
      } catch (err) {
        this.log.error({ err }, 'worker iteration failed');
      }
      try {
        await sleep(this.options.pollMs, undefined, { signal: this.abort.signal });
      } catch {
        // aborted by stop()
      }
    }
  }

  /** @param {RunRow} run */
  async #execute(run) {
    const startedAt = this.now();
    const ownerToken = /** @type {string} */ (run.owner_token);
    const control = new AbortController();
    this.controllers.set(run.id, control);
    // A run that was replaced or cancelled between claim and execute is aborted before the call.
    if (run.cancel_requested === 1) control.abort();
    const heartbeat = setInterval(() => {
      try {
        const ok = this.runs.heartbeat(run.id, ownerToken, this.now(), this.options.leaseMs);
        if (!ok) this.log.warn({ job: run.job_name, run: run.id }, 'heartbeat found the lease already reassigned; ownership lost mid-call');
        // While stop() drains there are no more passes to answer a cancel.
        if (!control.signal.aborted && this.runs.cancelRequested(run.id)) control.abort();
      } catch (err) {
        this.log.warn({ err, job: run.job_name, run: run.id }, 'heartbeat failed; retried at the next beat');
      }
    }, this.options.heartbeatMs).unref();
    try {
      const job = this.jobs.get(run.job_name);
      /** @type {{ startedAt: number, error: string|null, httpStatus: number|null, response: string|null, retryable: boolean, cancelled?: boolean }} */
      let outcome;
      if (!job) {
        outcome = { startedAt, error: 'job no longer exists', httpStatus: null, response: null, retryable: false };
      } else {
        try {
          const target = JSON.parse(job.target);
          const result = await this.caller.call({ job: job.name, run: run.public_id, attempt: run.attempt, target, targetKey: job.target_key, timeoutMs: job.timeout_ms, signal: control.signal });
          outcome = { startedAt, error: null, httpStatus: result.httpStatus, response: result.response, retryable: false };
        } catch (err) {
          const e = /** @type {{ message: string, code?: string, httpStatus?: number|null, response?: string, retryable?: boolean }} */ (err);
          outcome = e.code === 'CANCELLED'
            ? { startedAt, error: 'cancelled by operator', httpStatus: null, response: null, retryable: false, cancelled: true }
            : { startedAt, error: e.message, httpStatus: e.httpStatus ?? null, response: e.response || null, retryable: e.retryable === true };
        }
      }
      const now = this.now();
      const decision = this.#decide(run, outcome, now);
      const updated = this.runs.finish(run.id, ownerToken, decision);
      if (updated === null) {
        this.log.warn({ job: run.job_name, run: run.id }, 'lease lost before this attempt could be recorded; result discarded, another worker already reclaimed it');
        return;
      }
      this.#applyOutcome(updated, decision.status, now);
    } finally {
      clearInterval(heartbeat);
      this.controllers.delete(run.id);
    }
  }

  /**
   * Pure: an attempt's outcome reduced to the shape `RunStore.finish` takes. No I/O.
   * @param {RunRow} run
   * @param {{ startedAt: number, error: string|null, httpStatus: number|null, response: string|null, retryable: boolean, cancelled?: boolean }} o
   * @param {number} now
   * @returns {FinishOutcome}
   */
  #decide(run, o, now) {
    const job = this.jobs.get(run.job_name);
    const durationMs = Math.max(0, now - o.startedAt);
    /** @type {Attempt[]} */
    const attempts = [...JSON.parse(run.attempts), { n: run.attempt, startedAt: new Date(o.startedAt).toISOString(), durationMs, httpStatus: o.httpStatus, error: o.error }];
    const retry = o.error !== null && o.retryable && run.attempt < run.max_attempts && job !== undefined;
    const status = o.cancelled ? 'cancelled' : o.error === null ? 'succeeded' : retry ? 'retrying' : 'failed';
    const nextAttemptAt = retry ? now + JobService.backoffMs(JSON.parse(/** @type {import('./types.js').JobRow} */ (job).retry), run.attempt, this.options.maxBackoffSec, this.random()) : null;
    return { status, finishedAt: status === 'retrying' ? null : now, durationMs, httpStatus: o.httpStatus, response: o.response, error: o.error, attempts, nextAttemptAt };
  }

  /**
   * Side effects once an outcome is durably written: the job's `last_status` (terminal only), the
   * auto-disable after too many failures in a row, in-process counters and logging.
   * @param {RunRow} run The row as `finish` returned it.
   * @param {'succeeded'|'retrying'|'failed'|'cancelled'} status
   * @param {number} now
   */
  #applyOutcome(run, status, now) {
    const exhausted = status !== 'retrying' && this.jobs.recordOutcome(run.job_name, now, status);
    this.counters[status === 'retrying' ? 'retried' : status]++;
    const meta = { job: run.job_name, run: run.public_id, attempt: run.attempt, status, httpStatus: run.http_status, durationMs: run.duration_ms, nextAttemptAt: run.next_attempt_at };
    if (status === 'failed') this.publisher.publish('ops.scheduler.job_failed', { job: run.job_name, run: run.public_id, attempts: run.attempt, httpStatus: run.http_status, error: run.error });
    if (status === 'succeeded') this.log.info(meta, 'run succeeded');
    else if (status === 'cancelled') this.log.warn(meta, 'run cancelled by operator');
    else this.log[status === 'failed' ? 'error' : 'warn']({ ...meta, error: run.error }, status === 'failed' ? 'run failed' : 'attempt failed, retry scheduled');
    if (exhausted && this.jobs.autoDisable(run.job_name, now)) {
      this.counters.autoDisabled++;
      const job = this.jobs.get(run.job_name);
      const failures = job ? Number(job.consecutive_failures) : null;
      this.publisher.publish('ops.scheduler.job_auto_disabled', { job: run.job_name, run: run.public_id, consecutiveFailures: failures, error: run.error });
      this.log.error({ job: run.job_name, run: run.public_id, consecutiveFailures: failures }, 'job disabled itself after consecutive failures; enable it again once the target is fixed');
    }
  }

  /**
   * Atomically reclaim every run whose lease has expired, labeling the reason `error`, and apply
   * each outcome. Shared by {@link recover} (startup, label "interrupted by restart") and
   * {@link #reclaimStale} (in-loop, label "lease expired").
   * @param {string} error
   */
  #reclaim(error) {
    const now = this.now();
    const recovered = this.runs.reclaimExpired(now, (run) => this.#decide(run, { startedAt: run.started_at ?? now, error, httpStatus: null, response: null, retryable: true }, now));
    for (const run of recovered) this.#applyOutcome(run, /** @type {'retrying'|'failed'} */ (run.status), now);
    return recovered;
  }

  /**
   * In-loop counterpart to {@link recover}: catches a run whose lease expired without a heartbeat
   * (this process's own hung call, or — once multi-process is a supported topology — another
   * process's crash) without waiting for a restart.
   */
  #reclaimStale() {
    const recovered = this.#reclaim('lease expired');
    if (recovered.length) this.log.warn({ n: recovered.length }, 'reclaimed runs whose lease expired without a heartbeat');
  }

  /** @param {number} now */
  #maintenance(now) {
    if (now - this.lastMaintenance < Worker.MAINTENANCE_INTERVAL_MS) return;
    this.lastMaintenance = now;
    const purged = this.runs.purge(now - this.options.retentionDays * 86_400_000);
    if (purged) this.log.info({ purged }, 'purged finished runs past retention');
    const staleHeartbeats = this.presence.purgeStale(now, Worker.MAINTENANCE_INTERVAL_MS * 5);
    if (staleHeartbeats) this.log.debug({ staleHeartbeats }, 'purged stale worker_heartbeat rows');
  }
}
