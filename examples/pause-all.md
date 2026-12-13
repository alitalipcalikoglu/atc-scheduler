# Pause-all

Before a database migration on the receivers, a deploy that takes every service down, or an incident where the targets must be left alone, stop the scheduler without touching every job:

```bash
scurl -X POST $SCHED/v1/pause -d '{}'
```

```json
{ "paused": true, "since": "2026-09-17T10:00:00.000Z", "by": "console", "until": null }
```

Needs a key with the `admin` role; `readwrite` gets `403 FORBIDDEN`. The pause is stored in the database, so every API and worker process sharing it sees it on its next pass.

While paused:

- no job fires, however due it is; `nextRunAt` stays where it was;
- no queued run is claimed, including runs that were already `pending` or `retrying`;
- calls already in flight finish normally and record their outcome;
- manual triggers (`POST /v1/jobs/:name/run`) still queue and wait for the resume;
- `GET /v1/info` shows `"paused": true` (no key needed), `GET /v1/stats` too, and `/metrics` has `scheduler_paused 1`.

## Timed pause

```bash
scurl -X POST $SCHED/v1/pause -d '{ "until": "2026-09-17T12:00:00+03:00" }'
```

The pause lifts itself at `until` (ISO 8601 with an offset, at most 30 days ahead; `INVALID_PAUSE` otherwise). Setting the pause again replaces `since`, `by` and `until`.

## Resume

```bash
scurl -X DELETE $SCHED/v1/pause
```

```json
{ "paused": false, "since": null, "by": null, "until": null, "lifted": { "paused": true, "since": "…", "by": "console", "until": null } }
```

Idempotent: `lifted` is `null` when nothing was paused. On resume every job whose firing time passed by more than `MISFIRE_THRESHOLD_MS` is a misfire and follows its own `misfire` policy ([firing-policies.md](firing-policies.md)): the default `fire_now` fires each such job once, `skip` lets the slot go, `catch_up` queues the missed slots. Queued runs are claimed again from the next pass.

Both calls are audited (`atc-scheduler.pause.set` with `until`, `atc-scheduler.pause.clear`).

## Reading the state

```bash
scurl $SCHED/v1/pause
curl -s $SCHED/v1/info | jq .paused
```

## Pitfalls

- Pause-all is not "disable every job": jobs keep their pointers and resume by themselves. To keep one job off after the resume, disable it (`PATCH { "enabled": false }`).
- A long pause with many `fire_now` jobs means a burst on resume; give the jobs that should not burst `misfire: skip`, or stagger them with `jitterSec`.
- The worker checks the pause once per pass (`POLL_MS`): a firing may still happen within one poll interval after the pause is set.
