import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { JobService } from '../src/domain/job-service.js';
import { ScheduleRule } from '../src/domain/schedule.js';
import { SchedulerError } from '../src/domain/errors.js';
import { OPS_KEY, READ_KEY, RW_KEY, bearer, buildApp, targetServer, testService } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const iso = (/** @type {number|null} */ t) => (t === null ? null : new Date(t).toISOString());
const T0 = Date.parse('2026-09-17T10:00:00Z');
const target = { url: 'https://api.example/x' };

test('policies: validation of the per-job firing policies and their defaults', () => {
  const { service, clock } = testService({ DEFAULT_DISABLE_AFTER_FAILURES: '5' });
  const job = service.create({ name: 'defaults', schedule: { cron: '0 * * * *' }, target }, 'console', clock.now());
  assert.deepEqual([job.misfire, job.overlap, job.max_concurrency, job.min_interval_sec, job.jitter_sec, job.disable_after_failures, job.consecutive_failures, job.disabled_reason], ['fire_now', 'skip', 1, 0, 0, 5, 0, null]);
  const full = service.create({ name: 'full', schedule: { cron: '0 * * * *' }, target, misfire: 'catch_up', overlap: 'queue', maxConcurrency: 4, minIntervalSec: 120, jitterSec: 30, disableAfterFailures: 0 }, 'console', clock.now());
  assert.deepEqual([full.misfire, full.overlap, full.max_concurrency, full.min_interval_sec, full.jitter_sec, full.disable_after_failures], ['catch_up', 'queue', 4, 120, 30, 0]);
  const fails = (/** @type {any} */ extra, /** @type {RegExp} */ re) => assert.throws(() => service.create({ name: 'bad', schedule: { cron: '0 * * * *' }, target, ...extra }, 'console', clock.now()), (/** @type {any} */ e) => e instanceof SchedulerError && e.code === 'INVALID_POLICY' && re.test(e.message));
  fails({ misfire: 'later' }, /misfire must be one of fire_now, skip, catch_up/);
  fails({ overlap: 'wait' }, /overlap must be one of skip, queue, replace/);
  fails({ maxConcurrency: 0 }, /maxConcurrency must be an integer between 1 and 64/);
  fails({ jitterSec: 301 }, /jitterSec/);
  fails({ minIntervalSec: -1 }, /minIntervalSec/);
  fails({ disableAfterFailures: 1.5 }, /disableAfterFailures/);
  const patched = service.update('defaults', { overlap: 'replace', maxConcurrency: 2 }, clock.now());
  assert.deepEqual([patched.overlap, patched.max_concurrency, patched.misfire], ['replace', 2, 'fire_now'], 'unmentioned policies keep their value');
});

test('misfire: fire_now fires once, skip records a skipped run, catch_up queues every missed occurrence up to MAX_CATCH_UP', () => {
  const { service, runs, jobs, clock } = testService({ MAX_CATCH_UP: '3' });
  for (const misfire of /** @type {const} */ (['fire_now', 'skip', 'catch_up'])) service.create({ name: misfire, schedule: { cron: '0 * * * *' }, target, misfire }, 'console', T0);
  // 11:00 fires on time (30 s of poll latency is below the threshold)
  clock.advance(60 * 60_000 + 30_000);
  assert.deepEqual(service.fireDue(clock.now()).map((r) => [r.job_name, r.status]), [['fire_now', 'pending'], ['skip', 'pending'], ['catch_up', 'pending']]);
  for (const r of runs.list({}, { limit: 10 })) runs.cancel(r.id, 'cleared', clock.now());
  // the worker was down from 11:00:30 until 15:40 — 12:00 to 15:00 were missed
  clock.advance(4 * 60 * 60_000 + 40 * 60_000 - 30_000);
  const fired = service.fireDue(clock.now());
  const by = (/** @type {string} */ name) => fired.filter((r) => r.job_name === name);
  assert.deepEqual(by('fire_now').map((r) => [r.status, iso(r.scheduled_for)]), [['pending', '2026-09-17T12:00:00.000Z']], 'one run, for the first missed occurrence');
  assert.deepEqual(by('skip').map((r) => [r.status, r.error]), [['skipped', 'misfire: skipped, 13200 s late']]);
  assert.equal(jobs.get('skip')?.last_status, 'skipped');
  assert.deepEqual(by('catch_up').map((r) => [r.status, iso(r.scheduled_for)]), [['pending', '2026-09-17T12:00:00.000Z'], ['pending', '2026-09-17T13:00:00.000Z'], ['pending', '2026-09-17T14:00:00.000Z']], 'three of four, oldest first');
  assert.match(String(by('catch_up')[0].error), /^misfire: more than 3 occurrences missed, those after 2026-09-17T14:00:00\.000Z dropped \(MAX_CATCH_UP\)$/);
  for (const name of ['fire_now', 'skip', 'catch_up']) assert.equal(iso(jobs.get(name)?.next_run_at ?? null), '2026-09-17T16:00:00.000Z', `${name}: pointer moved past now`);
});

test('regression: catch_up works out no more occurrences than it queues, however long the outage', (t) => {
  const { service, clock } = testService({ MAX_CATCH_UP: '3' });
  service.create({ name: 'min', schedule: { cron: '* * * * *' }, target, misfire: 'catch_up' }, 'console', T0);
  clock.advance(30 * 86_400_000);
  const next = t.mock.method(ScheduleRule, 'next');
  assert.equal(service.fireDue(clock.now()).length, 3);
  assert.ok(next.mock.callCount() <= 5, `${next.mock.callCount()} occurrences computed`);
});

test('regression: replace stops the running call at the next pass, for a firing and for a request from another process', async () => {
  const { service, worker, runs, clock } = testService({ LEASE_MS: '300000', HEARTBEAT_MS: '60000' });
  let calls = 0;
  worker.caller = /** @type {any} */ ({ call: (/** @type {{ signal: AbortSignal }} */ { signal }) => {
    calls++;
    return new Promise((_res, rej) => { signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { code: 'CANCELLED' }))); });
  } });
  const settle = () => new Promise((r) => { setImmediate(r); });
  service.create({ name: 'r', schedule: { cron: '* * * * *' }, target, overlap: 'replace' }, 'console', clock.now());
  const first = service.trigger('r', clock.now());
  void worker.tick(clock.now());
  await settle();
  assert.deepEqual([calls, runs.get(first.id)?.status], [1, 'running']);
  clock.advance(61_000);
  void worker.tick(clock.now());
  await settle();
  assert.equal(runs.get(first.id)?.status, 'cancelled', 'the firing that replaces it aborts it in the same pass');
  void worker.tick(clock.now());
  await settle();
  const [second] = runs.list({ jobName: 'r', status: 'running' }, { limit: 1 });
  assert.equal(calls, 2);
  runs.requestCancel(second.id);
  worker.stopClaiming();
  await worker.tick(clock.now());
  assert.equal(runs.get(second.id)?.status, 'cancelled', 'also while nothing new is claimed');
});

test('overlap: queue stacks runs behind the active one, replace cancels queued runs and asks the running one to stop; manual triggers follow the same policy', () => {
  const { service, runs, clock } = testService();
  service.create({ name: 'q', schedule: { cron: '0 * * * *' }, target, overlap: 'queue' }, 'console', T0);
  service.create({ name: 'r', schedule: { cron: '0 * * * *' }, target, overlap: 'replace' }, 'console', T0);
  const first = { q: service.trigger('q', clock.now()), r: service.trigger('r', clock.now()) };
  // both running
  const claimed = runs.claim(clock.now(), 10, 30_000);
  assert.deepEqual(claimed.map((c) => c.job_name).sort(), ['q', 'r']);
  // a second manual trigger: queue accepts, replace replaces
  const q2 = service.trigger('q', clock.now());
  assert.equal(q2.status, 'pending');
  assert.equal(runs.claim(clock.now(), 10, 30_000).length, 0, 'maxConcurrency 1 holds the queued run back while the first runs');
  const r2 = service.trigger('r', clock.now());
  assert.deepEqual([r2.status, r2.error], ['pending', 'replaced 0 queued and 1 running run(s)']);
  assert.equal(runs.get(first.r.id)?.cancel_requested, 1, 'the running run was asked to stop');
  const r3 = service.trigger('r', clock.now());
  assert.deepEqual([runs.get(r2.id)?.status, runs.get(r2.id)?.error], ['cancelled', 'replaced by a newer firing']);
  assert.equal(r3.error, 'replaced 1 queued and 0 running run(s)');
  // schedule firings do the same
  clock.advance(60 * 60_000);
  const fired = service.fireDue(clock.now());
  assert.deepEqual(fired.map((f) => [f.job_name, f.status]), [['q', 'pending'], ['r', 'pending']]);
  assert.equal(runs.get(r3.id)?.status, 'cancelled');
  assert.equal(runs.list({ jobName: 'q' }, { limit: 10 }).filter((x) => x.status === 'pending').length, 2, 'queue: two waiting behind the running one');
});

test('maxConcurrency and minIntervalSec: the claim caps a job across runs, the schedule keeps its spacing', () => {
  const { service, runs, jobs, clock } = testService();
  service.create({ name: 'par', schedule: { cron: '* * * * *' }, target, overlap: 'queue', maxConcurrency: 2 }, 'console', T0);
  for (let i = 0; i < 4; i++) service.trigger('par', clock.now());
  assert.equal(runs.claim(clock.now(), 10, 30_000).length, 2, 'two of four');
  assert.equal(runs.claim(clock.now(), 10, 30_000).length, 0, 'at the cap');
  // every-minute schedule, but at least ten minutes apart
  const spaced = service.create({ name: 'spaced', schedule: { cron: '* * * * *' }, target, minIntervalSec: 600 }, 'console', T0);
  assert.equal(iso(spaced.next_run_at), '2026-09-17T10:01:00.000Z', 'the first firing is the schedule\'s own');
  clock.advance(60_000);
  service.fireDue(clock.now());
  assert.equal(iso(jobs.get('spaced')?.next_run_at ?? null), '2026-09-17T10:11:00.000Z', 'the next one keeps the spacing');
});

test('jitter: a random delay up to jitterSec is added to each scheduled firing; the schedule advances from the undelayed instant', () => {
  const { service, jobs, clock } = testService();
  service.random = () => 0.5;
  const job = service.create({ name: 'jit', schedule: { cron: '0 * * * *' }, target, jitterSec: 120 }, 'console', T0);
  assert.deepEqual([iso(job.next_run_at), iso(job.next_base_at)], ['2026-09-17T11:01:00.000Z', '2026-09-17T11:00:00.000Z']);
  clock.advance(61 * 60_000 + 5_000);
  const [run] = service.fireDue(clock.now());
  assert.equal(iso(run.scheduled_for), '2026-09-17T11:01:00.000Z');
  const after = /** @type {import('../src/types.js').JobRow} */ (jobs.get('jit'));
  assert.deepEqual([iso(after.next_run_at), iso(after.next_base_at)], ['2026-09-17T12:01:00.000Z', '2026-09-17T12:00:00.000Z'], 'no drift: the base moves by the schedule');
  const plain = service.update('jit', { jitterSec: 0 }, clock.now());
  assert.equal(iso(plain.next_run_at), '2026-09-17T12:00:00.000Z', 'changing the jitter recomputes the firing');
});

test('jitter: a delay longer than the interval drops no occurrence', () => {
  const { service, jobs, clock } = testService();
  service.random = () => 0.999;
  service.create({ name: 'dense', schedule: { cron: '* * * * *' }, target, jitterSec: 300, overlap: 'queue' }, 'console', T0);
  let runs = 0;
  for (let s = 0; s < 600; s++) runs += service.fireDue(clock.advance(1_000)).length;
  assert.equal(runs, 9, 'one for each minute from 10:01 to 10:09; the one of 10:10 is still delayed');
  assert.equal(iso(jobs.get('dense')?.next_base_at ?? null), '2026-09-17T10:10:00.000Z');
});

test('update: a firing that waits for its jitter survives a change of jitter, spacing or an unchanged schedule', () => {
  const { service, clock } = testService();
  service.random = () => 0.5;
  service.create({ name: 'owed', schedule: { cron: '0 * * * *' }, target, jitterSec: 120 }, 'console', T0);
  clock.advance(60 * 60_000 + 10_000);
  for (const patch of [{ jitterSec: 30 }, { minIntervalSec: 60 }, { schedule: { cron: '0 * * * *' } }]) assert.equal(iso(service.update('owed', patch, clock.now()).next_run_at), '2026-09-17T11:01:00.000Z');
  assert.equal(iso(service.update('owed', { schedule: { cron: '30 * * * *' } }, clock.now()).next_base_at), '2026-09-17T11:30:00.000Z', 'a new schedule starts over');
});

test('auto-disable: after disableAfterFailures failed runs in a row the job disables itself; enabling it again clears the state', async (t) => {
  const srv = await targetServer(() => ({ status: 500 }));
  t.after(srv.close);
  const events = /** @type {{ type: string, data: any }[]} */ ([]);
  const publisher = /** @type {any} */ ({ publish: (/** @type {string} */ type, /** @type {any} */ data) => events.push({ type, data }) });
  const { service, worker, jobs, clock } = testService({}, publisher);
  service.create({ name: 'dying', schedule: { cron: '* * * * *' }, target: { url: `${srv.url}/x` }, retry: { max: 0 }, disableAfterFailures: 2 }, 'console', clock.now());
  service.trigger('dying', clock.now());
  await worker.tick();
  let job = /** @type {import('../src/types.js').JobRow} */ (jobs.get('dying'));
  assert.deepEqual([job.enabled, job.consecutive_failures, job.disabled_reason], [1, 1, null]);
  service.trigger('dying', clock.now());
  await worker.tick();
  job = /** @type {import('../src/types.js').JobRow} */ (jobs.get('dying'));
  assert.deepEqual([job.enabled, job.consecutive_failures, job.disabled_reason, job.next_run_at], [0, 2, 'failures', null]);
  assert.equal(worker.counters.autoDisabled, 1);
  assert.deepEqual(events.map((e) => e.type), ['ops.scheduler.job_failed', 'ops.scheduler.job_failed', 'ops.scheduler.job_auto_disabled']);
  assert.deepEqual(events[2].data.consecutiveFailures, 2);
  assert.equal(jobs.counts().autoDisabled, 1);
  // a third failure while disabled does not disable twice; enabling clears the count
  service.trigger('dying', clock.now());
  await worker.tick();
  assert.equal(worker.counters.autoDisabled, 1);
  job = service.update('dying', { enabled: true }, clock.now());
  assert.deepEqual([job.enabled, job.consecutive_failures, job.disabled_reason, job.next_run_at !== null], [1, 0, null, true]);
});

test('cancel in flight: the API aborts the HTTP call of a running run; another process\'s cancel arrives through the row', async (t) => {
  const srv = await targetServer(() => ({ status: 200, delayMs: 1_500 }));
  t.after(srv.close);
  const { app, service, worker, runs, clock } = await buildApp({ HEARTBEAT_MS: '250', LEASE_MS: '2000' });
  t.after(() => app.close());
  service.create({ name: 'slow', schedule: { cron: '0 * * * *' }, target: { url: `${srv.url}/slow` }, retry: { max: 3 }, overlap: 'queue' }, 'console', clock.now());
  const a = service.trigger('slow', clock.now());
  const pass = worker.tick();
  await sleep(100);
  assert.equal(runs.get(a.id)?.status, 'running');
  const started = Date.now();
  let res = await app.inject({ method: 'POST', url: `/v1/runs/${a.public_id}/cancel`, headers: bearer(RW_KEY) });
  assert.equal(res.statusCode, 200);
  assert.deepEqual([json(res).run.status, json(res).run.cancelRequested], ['running', true], 'the row flips once the worker records the abort');
  await pass;
  assert.ok(Date.now() - started < 1_000, 'did not wait for the target to answer');
  const done = /** @type {import('../src/types.js').RunRow} */ (runs.get(a.id));
  assert.deepEqual([done.status, done.error, done.attempt, done.next_attempt_at], ['cancelled', 'cancelled by operator', 1, null], 'cancelled, not retried');
  assert.equal(worker.counters.cancelled, 1);
  res = await app.inject({ method: 'POST', url: `/v1/runs/${a.public_id}/cancel`, headers: bearer(RW_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [409, 'RUN_NOT_CANCELLABLE']);
  // cross-process: only the row is marked (no in-process abort); without a loop here, the heartbeat notices within HEARTBEAT_MS
  const b = service.trigger('slow', clock.now());
  const pass2 = worker.tick();
  await sleep(100);
  assert.equal(runs.requestCancel(b.id), true);
  await pass2;
  assert.equal(runs.get(b.id)?.status, 'cancelled');
  assert.equal(worker.counters.cancelled, 2);
  const list = json(await app.inject({ url: '/v1/runs?status=cancelled', headers: bearer(READ_KEY) }));
  assert.equal(list.items.length, 2);
});

test('pause-all: admin only; nothing fires or is claimed while paused, manual triggers queue, late jobs follow their misfire policy on resume', async (t) => {
  const { app, service, worker, runs, jobs, clock } = await buildApp();
  t.after(() => app.close());
  service.create({ name: 'hourly', schedule: { cron: '0 * * * *' }, target, misfire: 'skip' }, 'console', T0);
  service.create({ name: 'tick', schedule: { cron: '* * * * *' }, target, misfire: 'fire_now' }, 'console', T0);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/pause', headers: bearer(OPS_KEY), payload: {} })).statusCode, 403, 'readwrite is not admin');
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/pause', headers: bearer(RW_KEY), payload: { until: '2026-09-17T09:00:00Z' } })).error.code, 'INVALID_PAUSE', 'until in the past');
  assert.equal(json(await app.inject({ method: 'POST', url: '/v1/pause', headers: bearer(RW_KEY), payload: { until: '2026-09-17T12:00:00.000' } })).error.code, 'INVALID_PAUSE', 'until without offset');
  let res = await app.inject({ method: 'POST', url: '/v1/pause', headers: bearer(RW_KEY), payload: {} });
  assert.deepEqual(json(res), { paused: true, since: '2026-09-17T10:00:00.000Z', by: 'console', until: null });
  assert.equal(json(await app.inject({ url: '/v1/info' })).paused, true);
  assert.equal(json(await app.inject({ url: '/v1/pause', headers: bearer(READ_KEY) })).paused, true);
  assert.match((await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body, /scheduler_paused 1/);
  // two hours pass; nothing fires, nothing is claimed
  clock.advance(2 * 60 * 60_000 + 30_000);
  await worker.tick();
  assert.equal(runs.list({}, { limit: 10 }).length, 0);
  const manual = service.trigger('hourly', clock.now());
  await worker.tick();
  assert.equal(runs.get(manual.id)?.status, 'pending', 'a manual trigger queues but is not claimed while paused');
  // resume: misfire policies apply (hourly missed 11:00 and 12:00 with skip; tick fires once now)
  res = await app.inject({ method: 'DELETE', url: '/v1/pause', headers: bearer(RW_KEY) });
  assert.deepEqual([res.statusCode, json(res).paused, json(res).lifted.by], [200, false, 'console']);
  assert.equal(json(await app.inject({ url: '/v1/info' })).paused, false);
  const fired = service.fireDue(clock.now());
  assert.deepEqual(fired.map((r) => [r.job_name, r.status]), [['tick', 'pending'], ['hourly', 'skipped']]);
  assert.equal(iso(jobs.get('hourly')?.next_run_at ?? null), '2026-09-17T13:00:00.000Z');
  assert.equal(runs.claim(clock.now(), 10, 30_000).length, 2, 'claims resume');
  // a timed pause lifts itself
  res = await app.inject({ method: 'POST', url: '/v1/pause', headers: bearer(RW_KEY), payload: { until: iso(clock.now() + 60_000) } });
  assert.equal(json(res).until, iso(clock.now() + 60_000));
  assert.equal(service.isPaused(clock.now()), true);
  clock.advance(60_001);
  assert.equal(service.isPaused(clock.now()), false);
  assert.equal(json(await app.inject({ method: 'DELETE', url: '/v1/pause', headers: bearer(RW_KEY) })).lifted, null);
});

test('API: policy fields round-trip through create, patch and the job view', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  let res = await app.inject({ method: 'POST', url: '/v1/jobs', headers: bearer(RW_KEY), payload: { name: 'p', schedule: { cron: '0 * * * *' }, target, misfire: 'catch_up', overlap: 'queue', maxConcurrency: 3, minIntervalSec: 60, jitterSec: 10, disableAfterFailures: 4 } });
  assert.equal(res.statusCode, 201, res.body);
  let job = json(res).job;
  assert.deepEqual([job.misfire, job.overlap, job.maxConcurrency, job.minIntervalSec, job.jitterSec, job.disableAfterFailures, job.consecutiveFailures, job.disabledReason], ['catch_up', 'queue', 3, 60, 10, 4, 0, null]);
  res = await app.inject({ method: 'PATCH', url: '/v1/jobs/p', headers: bearer(RW_KEY), payload: { overlap: 'replace' } });
  job = json(res).job;
  assert.deepEqual([job.overlap, job.misfire], ['replace', 'catch_up']);
  res = await app.inject({ method: 'POST', url: '/v1/jobs', headers: bearer(RW_KEY), payload: { name: 'bad', schedule: { cron: '0 * * * *' }, target, misfire: 'whenever' } });
  assert.equal(res.statusCode, 400);
  res = await app.inject({ method: 'POST', url: '/v1/jobs', headers: bearer(RW_KEY), payload: { name: 'bad', schedule: { cron: '0 * * * *' }, target, maxConcurrency: 65 } });
  assert.equal(res.statusCode, 400);
  assert.equal(JobService.MAX_CONCURRENCY, 64);
});
