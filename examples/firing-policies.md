# Firing policies

Six optional fields on a job decide what a firing does in the awkward cases: when it is late, when the previous run is still going, how many runs may execute at once, how close two firings may be, whether to spread firings out, and when to give up on a job that keeps failing. All of them can be set at creation and changed with `PATCH /v1/jobs/:name`; every one has a default that matches the behaviour before they existed.

```bash
scurl -X POST $SCHED/v1/jobs -d '{
  "name": "warehouse.sync",
  "schedule": { "cron": "*/5 * * * *" },
  "target": { "url": "https://api.example/sync" },
  "misfire": "catch_up",
  "overlap": "queue",
  "maxConcurrency": 2,
  "minIntervalSec": 120,
  "jitterSec": 30,
  "disableAfterFailures": 5
}'
```

The job view echoes them, plus two read-only fields: `consecutiveFailures` and `disabledReason`.

## Misfire: a firing that is late

A firing is a misfire when its time passed by more than `MISFIRE_THRESHOLD_MS` (default 60 s). That happens when the worker was down, when the service was paused ([pause-all.md](pause-all.md)) or when the worker could not keep up. Ordinary poll latency is below the threshold and fires as usual.

| `misfire` | On resume | Use for |
|---|---|---|
| `fire_now` (default) | One run now; `scheduledFor` is the first missed slot. The schedule continues from now | "Run it, late is better than never": reports, syncs |
| `skip` | One `skipped` run with `error: "misfire: skipped, 7200 s late"`; the schedule continues from now | Things that only make sense at their time: a 09:00 reminder |
| `catch_up` | One `pending` run per missed occurrence, oldest first, up to `MAX_CATCH_UP` (default 10). More than that: the rest are dropped and the first run's `error` notes it (`misfire: more than 10 occurrences missed, those after 2026-09-17T14:00:00.000Z dropped (MAX_CATCH_UP)`) | Per-slot work where every slot matters: hourly aggregation whose receiver reads `scheduledFor` |

Catch-up runs always queue, whatever the overlap policy: they are the backlog, and `maxConcurrency` paces them (with the default 1 they run one after another).

## Overlap: a firing while the previous run is still active

| `overlap` | What happens | Manual trigger |
|---|---|---|
| `skip` (default) | A `skipped` run is recorded with `error: "previous run still active"`; nothing queues | `409 RUN_ACTIVE` |
| `queue` | The run is queued behind the active one and starts when a slot is free | queues |
| `replace` | Queued and retrying runs of the job are cancelled (`error: "replaced by a newer firing"`), the running one is asked to stop (its worker aborts the call within `POLL_MS` and records `cancelled`), then the new run is queued. The new run's `error` notes what it replaced | replaces |

`replace` suits "latest state wins" work: a cache refresh that is already stale by the time the next one is due. `queue` suits work that must not be lost but may run late. Watch `scheduler_runs{status="pending"}` with `queue`: a target that is slower than the schedule grows the queue without bound until `minIntervalSec` or a slower cron catches up.

## maxConcurrency: runs of one job at the same time

Default 1: one run of a job executes at a time, across every worker process sharing the database. A queued run of a job at its cap waits for the next pass; the global `WORKER_CONCURRENCY` still bounds the total. Raise it (at most 64) only when the target can take parallel calls for the same job and the work is independent per run (catch-up backlogs, `queue` overlap with a slow target).

## minIntervalSec: spacing between scheduled firings

The schedule says when; `minIntervalSec` says how close two scheduled firings may be. A cron occurrence closer than that to the previous firing's slot is skipped over without a run. `*/1 * * * *` with `minIntervalSec: 600` fires every ten minutes on a minute boundary. Manual triggers ignore it.

## jitterSec: spreading firings out

Twenty jobs on `0 * * * *` hit their targets in the same second. `jitterSec: 120` adds a random 0 to 120 s to each firing. `nextRunAt` shows the delayed instant, the run's `scheduledFor` too; the schedule advances from the undelayed instant, so firings never drift later and later. At most 300 s, and never more than half the way to the next occurrence, so a delay never swallows a firing: `* * * * *` spreads over 0 to 30 s whatever `jitterSec` says. Changing the jitter or the spacing while a firing waits for its delay leaves that firing as it is.

## disableAfterFailures: giving up on a broken job

A job that fails run after run keeps a dead target busy and floods the history. With `disableAfterFailures: 5` the fifth `failed` run in a row (a run that used up its retries or failed permanently; skipped and cancelled runs do not count) disables the job:

```json
{ "enabled": false, "disabledReason": "failures", "consecutiveFailures": 5, "nextRunAt": null }
```

The event `ops.scheduler.job_auto_disabled` is published ([events.md](events.md)), `scheduler_jobs{state="auto_disabled"}` and `scheduler_jobs_auto_disabled_total` move, and the log has an error line. Fix the target, then enable the job again:

```bash
scurl -X PATCH $SCHED/v1/jobs/warehouse.sync -d '{ "enabled": true }'
```

Enabling clears `disabledReason` and `consecutiveFailures`; a success does too. `DEFAULT_DISABLE_AFTER_FAILURES` sets the value for jobs that do not name one (0, the default, never disables).

## Pitfalls

- `misfire` only looks at scheduled firings; a manual run is never a misfire.
- `skip` under `overlap` and `skip` under `misfire` both record `skipped` runs; the `error` text tells them apart.
- `replace` cancels work in flight: the receiver may have done half of it. Use it only when a newer run makes the older one worthless.
- Policy values are validated server-side as well: a wrong word or an out-of-range number is `400 INVALID_POLICY`.
