# Manual runs

Scenario: the nightly report failed and the fix is deployed; run it now instead of waiting for 03:00.

```bash
scurl -X POST $SCHED/v1/jobs/nightly.report/run
```

`202`:

```json
{ "run": { "id": "run_mgx1k2ab0123456789abcd13", "job": "nightly.report", "trigger": "manual", "status": "pending", "scheduledFor": "2026-09-18T09:12:44.000Z", "attempt": 0, "maxAttempts": 4, "nextAttemptAt": "2026-09-18T09:12:44.000Z", … } }
```

The run is queued and picked up within `POLL_MS`. It uses the job's target, timeout and retry policy exactly like a scheduled firing; only `trigger` differs. The schedule is untouched: the next regular firing still happens.

Manual runs work on paused jobs too (`enabled: false`), which makes a paused job a handy "run on demand only" definition.

## Triggers follow the overlap policy

With the default `overlap: skip`, a job that has a `pending`, `running` or `retrying` run refuses another trigger:

```json
{ "error": { "code": "RUN_ACTIVE", "message": "job \"nightly.report\" already has a queued or running run" } }
```

`409`. Wait for it, or cancel it. With `overlap: queue` the trigger queues behind the active run and starts when `maxConcurrency` allows; with `overlap: replace` the active run is cancelled (a running one is asked to stop) and the new run takes its place. See [firing-policies.md](firing-policies.md).

## Cancelling

```bash
scurl -X POST $SCHED/v1/runs/run_mgx1k2ab0123456789abcd13/cancel
```

A `pending` or `retrying` run ends `cancelled` right away. A `running` run is asked to stop: the answer still says `"status": "running"` with `"cancelRequested": true`; the worker that owns it aborts the HTTP call (at once in the same process, within `HEARTBEAT_MS` from another process) and records `cancelled` with `error: "cancelled by operator"`. The run is not retried, whatever its retry policy. A run that already finished is `409 RUN_NOT_CANCELLABLE`.

The target may have received the request before the abort: a cancel interrupts the call, it does not undo work the receiver already did.

## Watching it finish

```bash
scurl $SCHED/v1/runs/run_mgx1k2ab0123456789abcd13
```

Poll until `status` is `succeeded`, `failed` or `cancelled`; `finishedAt`, `durationMs`, `httpStatus` and `response` are then filled. A console can show the run page and refresh it on demand; there is no push channel.

## Needs the write role

Triggering and cancelling change state, so they need a `write` or `readwrite` key. A read key gets `403 FORBIDDEN`.
