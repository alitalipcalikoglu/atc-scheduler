# Schedules

## Cron

Five fields: `minute hour day-of-month month day-of-week`.

| Field | Values | Names |
|---|---|---|
| minute | 0–59 | |
| hour | 0–23 | |
| day-of-month | 1–31 | |
| month | 1–12 | `jan` … `dec` |
| day-of-week | 0–7 (0 and 7 = Sunday) | `sun` … `sat` |

Each field takes `*`, a value, a range `a-b`, a list `a,b,c`, and steps `*/n` or `a-b/n` (`5/20` means 5, 25, 45). Aliases: `@hourly`, `@daily` (`@midnight`), `@weekly`, `@monthly`, `@yearly` (`@annually`). Case does not matter.

When both day-of-month and day-of-week are restricted, either one matching fires the job (`0 12 13 * fri` = the 13th and every Friday), as in Vixie cron. A field that starts with `*` does not count as restricted, with a step or without: `0 12 */2 * mon` fires on odd days that are Mondays.

| Expression | Meaning |
|---|---|
| `*/5 * * * *` | every 5 minutes |
| `0 9 * * mon-fri` | 09:00 on weekdays |
| `0 0 1 * *` | midnight on the first of every month |
| `30 4 * * sun` | 04:30 every Sunday |
| `0 */6 * * *` | 00:00, 06:00, 12:00, 18:00 |
| `0 0 29 2 *` | every leap day (accepted; fires in 2028) |

Rejected: wrong field count, out-of-range values, `*/0`, ranges out of order, days that never occur in the listed months (`0 0 31 feb *`).

## Timezones

`timezone` is an IANA name (`Europe/Istanbul`, `America/New_York`, `UTC`). Missing → `DEFAULT_TIMEZONE`. `GET /v1/timezones` lists what the runtime knows.

Wall-clock semantics: `0 9 * * *` in `Europe/Berlin` fires at 09:00 Berlin time all year, 07:00 UTC in summer and 08:00 UTC in winter. `nextRunAt` in responses is always UTC.

Daylight saving edges:

- A wall time that does not exist (02:30 on the spring-forward night) is skipped that day.
- A wall time that occurs twice (fall-back night) fires once, at the first occurrence.

## Preview

Check an expression before saving a job:

```bash
scurl "$SCHED/v1/schedule/preview?cron=0%209%20*%20*%20mon-fri&timezone=Europe/Istanbul&count=3"
```

```json
{ "cron": "0 9 * * mon-fri", "timezone": "Europe/Istanbul", "next": ["2026-09-18T06:00:00.000Z", "2026-09-21T06:00:00.000Z", "2026-09-22T06:00:00.000Z"] }
```

`count` 1–50, default 5. Invalid input answers `400 INVALID_SCHEDULE` with the reason.

## One-shot

`{ "at": "2026-10-01T06:00:00Z" }`: fires once. Any ISO 8601 date-time **with** a UTC designator or offset (`Z`, `+03:00`) is accepted and stored as UTC; a time without one is refused (`INVALID_SCHEDULE`), as it would mean the server's local time. `cron` and `at` exclude each other. After firing, `nextRunAt` is `null`; patch `schedule.at` to arm it again.

## When the process was down

Each job stores only its next firing. If the service was stopped from 02:00 to 05:00, a job due at 03:00 and 04:00 has one misfire at start, and its `misfire` policy decides: `fire_now` (default) fires **once** right after start (the run's `scheduledFor` says 03:00), `skip` records one `skipped` run and waits for the next regular slot, `catch_up` queues a run for 03:00 and one for 04:00. Runs record `scheduledFor` (the slot) separately from `startedAt`, so the delay is visible. For planned downtime, pause the whole service (`POST /v1/pause`, [pause-all.md](pause-all.md)) or set the right policy per job ([firing-policies.md](firing-policies.md)).

## When the previous run is still going

With the default `overlap: skip`, a firing whose job still has an active run (`pending`, `running` or `retrying`) is recorded as a `skipped` run with `error: "previous run still active"`, and the pointer moves on. Nothing queues up behind a slow or retrying job. `lastStatus` on the job shows `skipped`; look at the active run to see why. `overlap: queue` and `overlap: replace` behave differently, see [firing-policies.md](firing-policies.md).

Keep in mind that a job retrying for an hour with a 5-minute schedule produces twelve skipped rows; that is intended, it is the record of what did not happen.
