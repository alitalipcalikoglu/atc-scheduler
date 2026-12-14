import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, jsonParser, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { SchedulerError } from '../domain/errors.js';
import { RunStore } from '../store/run-store.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';
import { AuditMetrics } from '../audit-metrics.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/**
 * HTTP surface: job management (write role), runs, previews and stats (read role).
 *
 * `worker` is `null` in the API-only role (Stage 6, `src/api-main.js`) — there is no in-process
 * `Worker` to read `.running`/`.inFlight`/`.counters` from, so readiness and stats fall back to
 * `presence` (`worker_heartbeat`, is ANY worker process alive right now) and `runs.runningCount()`
 * (how many runs are in flight, durable and true regardless of which process is running them).
 * `counters` (succeeded/failed/retried/skipped *since this process started*) has no DB-backed
 * equivalent by design — it is inherently per-process — so it reports `null` from an API-only
 * process rather than a misleading always-zero.
 */
export class SchedulerApi {
  static READY_CACHE_MS = 10_000;
  static STATS_WINDOW_MS = 86_400_000;
  /** A worker_heartbeat row older than this many worker heartbeat intervals is considered dead. */
  static PRESENCE_STALE_FACTOR = 4;

  /**
   * Audit meta for a job patch. Target headers and body may hold credentials, so only header
   * names are kept and the body is dropped.
   * @param {Record<string, any>} patch
   */
  static auditPatch(patch) {
    if (!patch?.target) return patch;
    const { url, method, headers } = patch.target;
    return { ...patch, target: { url, method, headers: Object.keys(headers ?? {}) } };
  }

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/job-service.js').JobService} deps.service
   * @param {import('../store/job-store.js').JobStore} deps.jobs
   * @param {import('../store/run-store.js').RunStore} deps.runs
   * @param {import('../store/heartbeat-store.js').HeartbeatStore} deps.presence
   * @param {import('../worker.js').Worker|null} deps.worker
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('../events/event-publisher.js').EventPublisher} [deps.publisher]
   * @param {() => number} [deps.now]
   */
  constructor({ config, audit, publisher, service, jobs, runs, presence, worker, db, version, logger, now = Date.now }) {
    this.config = config;
    this.audit = audit;
    this.publisher = publisher ?? null;
    this.service = service;
    this.jobs = jobs;
    this.runs = runs;
    this.presence = presence;
    this.worker = worker;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.now = now;
    this.auth = new ApiKeyAuth(config.apiKeys);
  }

  /** `'running'`/`'stopped'`, from the in-process `Worker` when there is one, else from `worker_heartbeat`. @param {number} [now] */
  workerStatus(now = Date.now()) {
    if (this.worker) return this.worker.running ? 'running' : 'stopped';
    const seenAt = this.presence.latest();
    return seenAt !== null && now - seenAt < this.config.heartbeatMs * SchedulerApi.PRESENCE_STALE_FACTOR ? 'running' : 'stopped';
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ logger: this.logger, logLevel: config.logLevel }),
      trustProxy: config.trustProxy,
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustProxy: config.trustProxy });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    // Action endpoints (run, cancel) take no body; clients that always send a JSON content type must not get a parse error.
    jsonParser(app);
    app.setErrorHandler(createErrorHandler(SchedulerError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: SchedulerApi.READY_CACHE_MS, extra: () => ({ worker: this.workerStatus() }) });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-scheduler',
      version: this.version,
      capabilities: ['cron-schedule', 'one-off-schedule', 'retry-backoff', 'http-target', 'misfire-policy', 'overlap-policy', 'concurrency-limit', 'jitter', 'auto-disable', 'cancel-in-flight', 'pause-all'],
      schemaVersion: this.db.schemaVersion,
      extra: () => ({ paused: this.service.isPaused() }),
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    // Role checks run before body validation so a wrong role gets 403, not a schema error.
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const admin = { preValidation: ApiKeyAuth.require('admin') };
    const name = (/** @type {FastifyRequest} */ r) => /** @type {{ name: string }} */ (r.params).name;
    const id = (/** @type {FastifyRequest} */ r) => {
      const publicId = /** @type {{ id: string }} */ (r.params).id;
      const internal = this.runs.idOf(publicId);
      if (internal === undefined) throw new SchedulerError('RUN_NOT_FOUND', `run ${publicId} not found`);
      return internal;
    };
    const query = (/** @type {FastifyRequest} */ r) => /** @type {Record<string, string|undefined>} */ (r.query);

    // ---- jobs
    api.post('/jobs', { config: { idempotent: true, audit: AuditClient.route('atc-scheduler.job.create', (_r, b) => ({ type: 'job', id: b.job.name })) }, ...write, schema: { body: Schemas.create } }, async (request, reply) => {
      const row = s.create(/** @type {any} */ (request.body), request.apiKey.id);
      reply.header('location', `/v1/jobs/${row.name}`);
      return reply.code(201).send({ job: Views.job(row) });
    });

    api.get('/jobs', { ...read, schema: { querystring: Schemas.listQuery } }, async (request) => {
      const q = query(request);
      const { items, nextCursor } = s.list({ q: q.q, tag: q.tag, enabled: q.enabled === undefined ? undefined : q.enabled === 'true' }, { limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      return { items: items.map(Views.job), nextCursor };
    });

    api.get('/jobs/:name', { ...read, schema: { params: Schemas.nameParams } }, async (request) => ({ job: Views.job(s.get(name(request))) }));

    api.patch('/jobs/:name', { config: { audit: AuditClient.route('atc-scheduler.job.update', (r) => ({ type: 'job', id: /** @type {any} */ (r.params).name }), (r) => ({ patch: SchedulerApi.auditPatch(/** @type {any} */ (r.body)) })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.patch } }, async (request) => ({ job: Views.job(s.update(name(request), /** @type {any} */ (request.body))) }));

    api.delete('/jobs/:name', { config: { audit: AuditClient.route('atc-scheduler.job.delete', (r) => ({ type: 'job', id: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.nameParams } }, async (request, reply) => {
      s.remove(name(request));
      return reply.code(204).send();
    });

    api.post('/jobs/:name/run', { config: { idempotent: true, audit: AuditClient.route('atc-scheduler.job.run', (r) => ({ type: 'job', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ run: b?.run?.id })) }, ...write, schema: { params: Schemas.nameParams } }, async (request, reply) => reply.code(202).send({ run: Views.run(s.trigger(name(request))) }));

    api.get('/jobs/:name/runs', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.runsQuery } }, async (request) => {
      s.get(name(request));
      return this.#runs({ ...query(request), job: name(request) });
    });

    // ---- runs
    api.get('/runs', { ...read, schema: { querystring: Schemas.runsQuery } }, async (request) => this.#runs(query(request)));
    api.get('/runs/:id', { ...read, schema: { params: Schemas.idParams } }, async (request) => ({ run: Views.run(s.run(id(request))) }));
    api.post('/runs/:id/cancel', { config: { idempotent: true, audit: AuditClient.route('atc-scheduler.run.cancel', (r) => ({ type: 'run', id: /** @type {any} */ (r.params).id }), (_r, b) => ({ status: b?.run?.status })) }, ...write, schema: { params: Schemas.idParams } }, async (request) => {
      const internal = id(request);
      const row = s.cancelRun(internal);
      // In-process worker: abort the call now instead of waiting for its next heartbeat.
      if (row.status === 'running') this.worker?.abortRun(internal);
      return { run: Views.run(row) };
    });

    // ---- pause-all (admin): nothing fires or is claimed until resumed; in-flight calls finish.
    api.get('/pause', read, async () => Views.pause(s.pauseState()));
    api.post('/pause', { config: { audit: AuditClient.route('atc-scheduler.pause.set', () => ({ type: 'scheduler', id: 'pause' }), (r) => ({ until: /** @type {any} */ (r.body)?.until ?? null })) }, ...admin, schema: { body: Schemas.pause } }, async (request) => Views.pause(s.pause(/** @type {any} */ (request.body ?? {}), request.apiKey.id)));
    api.delete('/pause', { config: { audit: AuditClient.route('atc-scheduler.pause.clear', () => ({ type: 'scheduler', id: 'pause' })) }, ...admin }, async () => {
      const lifted = s.resume();
      return { ...Views.pause(null), lifted: lifted === null ? null : Views.pause(lifted) };
    });

    // ---- helpers for operators and consoles
    api.get('/schedule/preview', { ...read, schema: { querystring: Schemas.previewQuery } }, async (request) => {
      const q = query(request);
      const p = s.preview(/** @type {string} */ (q.cron), q.timezone, q.count ? Number(q.count) : 5);
      return { ...p, next: p.next.map((t) => new Date(t).toISOString()) };
    });
    api.get('/target-keys', read, async () => ({ items: [...this.config.targetKeys.keys()].sort(), nextCursor: null }));
    api.get('/timezones', read, async () => ({ items: Intl.supportedValuesOf('timeZone'), nextCursor: null }));

    api.get('/stats', read, async () => this.#stats());
  }

  /** @param {Record<string, string|undefined>} q */
  #runs(q) {
    const limit = q.limit ? Number(q.limit) : 50;
    const beforeId = q.cursor ? Cursor.decode(q.cursor, SchedulerApi.#isRunCursor).seq : undefined;
    const rows = this.runs.list({ jobName: q.job, status: /** @type {any} */ (q.status) }, { limit: limit + 1, beforeId });
    const { items, nextCursor } = Page.of(rows, limit, (last) => ({ seq: last.id }));
    return { items: items.map(Views.run), nextCursor };
  }

  /**
   * Shape of the run lists' opaque cursor: `{ seq }`, the internal position of the last run on the page.
   * @param {Record<string, unknown>} p
   * @returns {p is { seq: number }}
   */
  static #isRunCursor(p) {
    return Number.isSafeInteger(p.seq) && /** @type {number} */ (p.seq) > 0;
  }

  #stats() {
    const now = this.now();
    const j = this.jobs.counts();
    const r = this.runs.stats(now - SchedulerApi.STATS_WINDOW_MS);
    return {
      paused: this.service.isPaused(now),
      jobs: { total: j.total, enabled: j.enabled, scheduled: j.scheduled, autoDisabled: j.autoDisabled, nextDueAt: Views.iso(j.nextDueAt) },
      runs: { byStatus: r.byStatus, last24h: r.recentByStatus, avgDurationMs24h: r.recentAvgDurationMs, topFailures24h: r.recentFailures },
      worker: this.worker
        ? { running: this.worker.running, inFlight: this.worker.inFlight.size, concurrency: this.config.workerConcurrency, sinceStart: { ...this.worker.counters } }
        : { running: this.workerStatus(now) === 'running', inFlight: this.runs.runningCount(), concurrency: this.config.workerConcurrency, sinceStart: null },
    };
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const j = this.jobs.counts();
      const r = this.runs.stats(Date.now() - SchedulerApi.STATS_WINDOW_MS);
      // Process-local since-start counters: zero (not omitted) from an API-only process — honest,
      // since this process itself never finished a run, rather than a gap a scraper has to explain.
      const c = this.worker?.counters ?? { succeeded: 0, failed: 0, retried: 0, skipped: 0, cancelled: 0, autoDisabled: 0 };
      const inFlight = this.worker ? this.worker.inFlight.size : this.runs.runningCount();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP scheduler_jobs Jobs by state.',
        '# TYPE scheduler_jobs gauge',
        `scheduler_jobs{state="enabled"} ${j.enabled}`,
        `scheduler_jobs{state="disabled"} ${j.total - j.enabled}`,
        `scheduler_jobs{state="auto_disabled"} ${j.autoDisabled}`,
        '# HELP scheduler_runs Stored runs by status.',
        '# TYPE scheduler_runs gauge',
        ...RunStore.STATUSES.map((s) => `scheduler_runs{status="${s}"} ${r.byStatus[s]}`),
        '# HELP scheduler_runs_finished_total Run outcomes since process start. Zero from an API-only process (this role never finishes a run itself).',
        '# TYPE scheduler_runs_finished_total counter',
        `scheduler_runs_finished_total{status="succeeded"} ${c.succeeded}`,
        `scheduler_runs_finished_total{status="failed"} ${c.failed}`,
        `scheduler_runs_finished_total{status="skipped"} ${c.skipped}`,
        `scheduler_runs_finished_total{status="cancelled"} ${c.cancelled}`,
        '# HELP scheduler_jobs_auto_disabled_total Jobs that disabled themselves after consecutive failures since process start. Zero from an API-only process.',
        '# TYPE scheduler_jobs_auto_disabled_total counter',
        `scheduler_jobs_auto_disabled_total ${c.autoDisabled}`,
        '# HELP scheduler_paused 1 while the pause-all switch is set (nothing fires or is claimed), else 0.',
        '# TYPE scheduler_paused gauge',
        `scheduler_paused ${this.service.isPaused() ? 1 : 0}`,
        '# HELP scheduler_attempts_retried_total Attempts that failed and were rescheduled since process start. Zero from an API-only process.',
        '# TYPE scheduler_attempts_retried_total counter',
        `scheduler_attempts_retried_total ${c.retried}`,
        '# HELP scheduler_in_flight Calls currently executing (durable, from the runs table, when this process has no worker of its own).',
        '# TYPE scheduler_in_flight gauge',
        `scheduler_in_flight ${inFlight}`,
        '# HELP scheduler_worker_up 1 if a worker process is currently alive (this process itself, or another one reporting through worker_heartbeat), else 0.',
        '# TYPE scheduler_worker_up gauge',
        `scheduler_worker_up ${this.workerStatus() === 'running' ? 1 : 0}`,
        '# HELP scheduler_next_due_seconds Seconds until the next scheduled firing (negative = overdue), -1 when nothing is scheduled.',
        '# TYPE scheduler_next_due_seconds gauge',
        `scheduler_next_due_seconds ${j.nextDueAt === null ? -1 : ((j.nextDueAt - Date.now()) / 1000).toFixed(0)}`,
        ...AuditMetrics.lines(this.audit),
        ...(this.publisher?.metricLines() ?? []),
        '# HELP scheduler_process_uptime_seconds Process uptime.',
        '# TYPE scheduler_process_uptime_seconds gauge',
        `scheduler_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
