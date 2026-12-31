# atc-scheduler

Cron and one-shot jobs that call HTTP endpoints: timezone-aware schedules, signed requests, bearer tokens by name, retries with exponential backoff, per-job firing policies (misfire, overlap, concurrency, spacing, jitter, auto-disable), in-flight cancel, a service-wide pause, full run history. HTTP only; the worker runs inside the same process.

Runtime dependencies: `fastify`, `@fastify/rate-limit`. Storage is SQLite via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set SCHEDULER_API_KEYS, SIGNING_SECRET; TARGET_KEYS for the services you call
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-scheduler .
docker run -p 3008:3008 -v atc-scheduler-data:/data --env-file .env atc-scheduler
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **A job** has a `name`, a `schedule` (`{ cron, timezone }` or `{ at }`), a `target` (`url`, `method`, custom `X-*` headers, JSON `body`), an optional `targetKey` (bearer token by name from `TARGET_KEYS`), `timeoutMs`, a `retry` policy, tags and an `enabled` bit. The job stores its next firing; pausing clears it, resuming recomputes it from now.
- **A run** is one firing, through all its attempts: `pending` → `running` → `succeeded` / `failed` / `cancelled`, or `retrying` between attempts. Manual triggers create runs the same way.
- **Firing policies**, per job: `overlap` says what a firing does while the previous run is still active (`skip`, the default, records a `skipped` run; `queue` queues behind it; `replace` cancels the active run and queues); `maxConcurrency` (default 1) caps how many runs of the job execute at once across every worker process; `minIntervalSec` keeps a minimum spacing between scheduled firings; `jitterSec` (≤ 300) adds a random delay to each firing so jobs sharing a cron line do not hit their targets together (the schedule advances from the undelayed instant); `misfire` says what a firing does when it is more than `MISFIRE_THRESHOLD_MS` late because the worker was down or paused (`fire_now`, the default, fires once; `skip` records a `skipped` run; `catch_up` queues one run per missed occurrence up to `MAX_CATCH_UP`); `disableAfterFailures` disables the job after that many `failed` runs in a row (`disabledReason: failures`; default `DEFAULT_DISABLE_AFTER_FAILURES`, 0 = never). See [examples/firing-policies.md](examples/firing-policies.md).
- **Cancel** ends a queued or retrying run at once; a running run is asked to stop and its worker aborts the HTTP call (`cancelled`, never retried). **Pause-all** (`POST /v1/pause`, admin) stops every firing and claim in every process until resumed, with an optional `until`; late jobs follow their misfire policy on resume.
- **Every call** carries `X-Scheduler-Job`, `X-Scheduler-Run`, `X-Scheduler-Attempt`, `X-Scheduler-Timestamp` and `X-Scheduler-Signature` (`t=<unix>,v2=HMAC-SHA256(SIGNING_SECRET, "<t>.<METHOD>\n<path?query>\n<body>")`, so a captured signature is bound to one route). Only `2xx` is success; redirects are not followed.
- **Retries**: `5xx`, `408`, `425`, `429`, timeouts, connection and DNS errors retry with `backoffSec × 2^(n-1)` (capped) spread by ±20 % jitter so a burst of failures does not retry in one burst; other `4xx`, `3xx` and blocked targets fail at once. Attempts interrupted by a restart are retried; a run whose outcome could not be recorded (database busy) keeps its lease and is reclaimed as `lease expired`. One job's firing error never stops the other due jobs of that pass.
- **Outbound safety**: `https://` only unless `TARGET_ALLOW_HTTP`; hosts allowlisted with `TARGET_ALLOWED_HOSTS`; private and loopback addresses blocked unless `TARGET_ALLOW_PRIVATE` (which requires the allowlist), link-local and cloud metadata addresses always; the resolved address is pinned for the connection.
- **Missed firings** while the process was down or paused are one misfire per job, handled by its `misfire` policy (by default one run for the first missed slot); the run's `scheduledFor` shows the slot.

## Boundaries

**Purpose:** run one HTTP call at a time, on a schedule or once, with retry.

**Responsibilities:** cron and one-off scheduling with timezone awareness; HTTP-target execution with retry/backoff; run history.

**Non-responsibilities:** scheduler ≠ generic queue — one named job triggers one HTTP call; there is no arbitrary task payload, no pub/sub, nothing another service can enqueue work onto beyond calling a pre-registered job's own trigger endpoint. It does not fan a single trigger out to multiple targets.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database, cached 10 s) with worker state; service identity (version, API version, capabilities, schema version, service-core version). |
| POST | `/v1/jobs` | write | `{ name, schedule, target, targetKey?, timeoutMs?, retry?, enabled?, description?, tags?, misfire?, overlap?, maxConcurrency?, minIntervalSec?, jitterSec?, disableAfterFailures? }` → `201 { job }`. |
| GET | `/v1/jobs` | read | Sorted by name; `q`, `tag`, `enabled`, `limit` ≤ 200, `cursor`. |
| GET / PATCH / DELETE | `/v1/jobs/:name` | read / write / write | Read; partial update (any field but `name`); delete with its runs. |
| POST | `/v1/jobs/:name/run` | write | Queue a run now → `202 { run }`; under `overlap: skip`, `409 RUN_ACTIVE` while one is active. |
| GET | `/v1/jobs/:name/runs` | read | That job's runs, newest first (`status`, `limit`, `before`). |
| GET | `/v1/runs` | read | All runs (`job`, `status`, `limit`, `before`). |
| GET | `/v1/runs/:id` | read | One run with every attempt. |
| POST | `/v1/runs/:id/cancel` | write | Cancel a `pending` or `retrying` run at once; ask a `running` one to stop (`cancelRequested`, the worker aborts the call). |
| GET / POST / DELETE | `/v1/pause` | read / admin / admin | Pause-all state; set it (`{ until? }`); lift it. |
| GET | `/v1/schedule/preview` | read | `cron`, `timezone?`, `count?` → next firings. |
| GET | `/v1/target-keys`, `/v1/timezones` | read | Configured token names (never values); IANA timezone list. |
| GET | `/v1/stats` | read | Pause flag, job counts (incl. auto-disabled), runs by status (all time and 24 h), top failures, worker state. |
| GET | `/metrics` | read | Prometheus text. |

Error codes: `VALIDATION_FAILED`, `INVALID_SCHEDULE`, `INVALID_TARGET`, `INVALID_POLICY`, `INVALID_PAUSE`, `UNKNOWN_TARGET_KEY`, `TARGET_KEY_MISMATCH` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `JOB_NOT_FOUND`, `RUN_NOT_FOUND`, `NOT_FOUND` (404); `JOB_EXISTS`, `RUN_ACTIVE`, `RUN_NOT_CANCELLABLE`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `BODY_TOO_LARGE` (413); `RATE_LIMITED` (429). Full contract: [openapi.yaml](openapi.yaml).

### A job in one request

```bash
curl -s -X POST http://localhost:3008/v1/jobs \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "name": "nightly.report", "schedule": { "cron": "0 3 * * *", "timezone": "Europe/Istanbul" },
        "target": { "url": "https://api.example/reports/daily", "body": { "full": true } }, "targetKey": "reports" }'
```

## Conventions

- Runs have ids in the platform's one format, `run_<time><random>` (also sent to targets as `x-scheduler-run` and in `ops.scheduler.job_failed`); jobs are named.
- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Cursors are opaque; one the list did not issue is `400 INVALID_CURSOR`.
- `POST /v1/jobs`, `POST /v1/jobs/{name}/run` and `POST /v1/runs/{id}/cancel` honour `Idempotency-Key`: a repeat with the same key (per API key and caller, 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`, so a retried manual run never fires twice.

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md), including [scheduling a feature-flag change](examples/flags-scheduled-change.md) through the flags service.

## Configuration

All settings come from environment variables and are validated at startup. See [.env.example](.env.example). Required: `SCHEDULER_API_KEYS`, `SIGNING_SECRET`.

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

Firing policies: `MISFIRE_THRESHOLD_MS` (default `60000`) is how late a firing may be before it counts as a misfire; `MAX_CATCH_UP` (default `10`) caps the runs one `catch_up` misfire queues; `DEFAULT_DISABLE_AFTER_FAILURES` (default `0`, off) is the `disableAfterFailures` of jobs that do not set one. The pause switch needs a key with the `admin` role.

Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`, at most `60000`; `30s` and the other duration forms are accepted) is how long the audit backlog may keep being delivered after the worker has drained. The force-exit budget is `MAX_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 10 000 (75 000 ms by default); PM2's `kill_timeout` in `ecosystem.config.cjs` is 690 000 ms, the largest value the validated ranges allow plus headroom. See [docs/READINESS.md](docs/READINESS.md).

## Breaking changes

- **1.50: every `TARGET_KEYS` entry names where it may be sent** (`name:secret@https://host:port`); startup refuses one without, and `npm run setup` of atc-stack writes its own. Jobs that send a key to another address of the same service (`localhost` for `127.0.0.1`) fail until the target or the entry is changed. A cron day field that starts with `*` and has a step (`*/2`) now has to match together with the other day field. `jitterSec` delays by at most half the way to the next occurrence.
- **1.38: retry jitter is two-sided and the console key needs `admin`.** Retry delays are now spread by ±20 % around `backoffSec × 2^(n-1)` instead of 0..+20 % on top of it, so the first retry of a 30 s policy lands between 24 s and 36 s. The pause-all switch (`POST`/`DELETE /v1/pause`) is the first `admin`-only route; give the console's key the `admin` role (atc-stack does so on `npm run setup`). Jobs created before 1.38 keep today's behaviour through the policy defaults (`misfire: fire_now`, `overlap: skip`, `maxConcurrency: 1`, no spacing, no jitter, no auto-disable).

- **1.34: signatures bind method and path.** `X-Scheduler-Signature` tags are now `v2 = HMAC-SHA256(SIGNING_SECRET, "<t>.<METHOD>\n<path?query>\n<body>")` instead of `v1` over the body alone, so a signature captured on one route cannot be replayed against another route of the same receiver within the 300 s window. Receivers that verify must include the method (upper case) and the request path with its query string, see [examples/receiving-calls.md](examples/receiving-calls.md); a receiver still checking `v1` rejects every call until it is updated. `SIGNING_SECRET` itself is unchanged.

## Security notes

- **At-least-once execution, not exactly-once.** If the target returns `2xx` but this process dies before the run's local `succeeded` state commits, the same run is retried and the target gets the same request again — do not assume the target sees each run only once. `X-Scheduler-Run` is the run row's own id and stays identical across every retry attempt of that run (only `X-Scheduler-Attempt` changes); a target can use it as an idempotency/deduplication key, but nothing in this service verifies a target actually does so. Each separate firing of a job (a new scheduled tick or a manual `POST /v1/jobs/:name/run`) creates a new run with its own new `X-Scheduler-Run` — distinct from a retry of an existing run.
- API keys compared in constant time; per-key rate limit; roles (`read` | `write` | `readwrite` | `admin`, the platform scheme) checked before body validation, so a key without the role gets `403 FORBIDDEN` first.
- Bearer tokens for targets live only in `TARGET_KEYS` (`name:secret@origin[+origin]`) and are sent to their own origins only, checked when a job is saved and at every call; jobs reference them by name and the API never returns them. Job headers may not set `Authorization`.
- SSRF guard on every call: scheme, host allowlist, credentials in URL, private/special address ranges (IPv4 and IPv6 including mapped and NAT64 forms), pinned address, no redirects, bounded response capture (1 KiB).
- Every call is signed; receivers can verify origin without a shared API key.
- Job definitions are validated when saved (schedule, target, headers, body size) so failures do not wait for the schedule.
- `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on every response; `Authorization` redacted from logs.
- Container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config` | `src/config.js` | Validated environment, key roles, target keys |
| `Database` | `src/db.js` | SQLite connection, migrations, transactions |
| `JobStore`, `RunStore`, `StateStore` | `src/store/` | Jobs with next-run pointers and failure counts; run queue, history, cancel requests and the per-job concurrency cap; the pause-all state |
| `CronExpression`, `WallClock` | `src/domain/cron.js` | Cron parsing and timezone-aware next-firing search |
| `ScheduleRule` | `src/domain/schedule.js` | Cron or one-shot normalisation |
| `JobService`, `SchedulerError` | `src/domain/` | Validation, lifecycle, firing with misfire/overlap/spacing/jitter, cancel, pause, preview |
| `NetGuard`, `HttpCaller` | `src/net/` | SSRF guard, the outbound call and its HMAC signature (core `Signer`) |
| `Worker` | `src/worker.js` | Firing loop, concurrency, retries, in-flight abort, auto-disable, recovery, retention |
| `SchedulerApi`, `ApiKeyAuth`, `Schemas`, `Views` | `src/http/` | Fastify routes, roles, shapes |

## Out of scope by design

- Job chains and dependencies ("run B after A"): have A's receiver trigger B (`POST /v1/jobs/b/run`).
- Sub-minute schedules: the smallest cron unit is a minute; a receiver that needs a tighter loop should own it.
- Payload templating (dates in the body): receivers know the time from `X-Scheduler-Timestamp` and the run's `scheduledFor`.
- E-mail or chat notifications on failure: the service publishes `ops.scheduler.job_failed` to atc-webhook-out; routing it to people is the job of a subscription (atc-status turns `ops.*` into e-mails).
- True multi-host distribution: every process (API or worker, however many) must reach the same `DB_PATH` file on one host — there is no network-shared counter store. Splitting a workload across hosts still means splitting jobs across separate `atc-scheduler` instances, each with its own database.

## Events

With `WEBHOOK_OUT_URL` set, a run that ends `failed` (retries used up, or a permanent error) publishes `ops.scheduler.job_failed`, and a job that disables itself after consecutive failures publishes `ops.scheduler.job_auto_disabled`. Best effort; see [examples/events.md](examples/events.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## API/worker runtime split

`src/index.js` (default) runs both the HTTP API and the worker loop in one process — nothing about
existing single-process deployments changes. Two more entry points exist for a split deployment:
`src/api-main.js` (HTTP only, never claims a run) and `src/worker-main.js` (worker only, no HTTP
listener at all, not even for health checks — PM2's own process state is the liveness signal). All
three share the same `Config`, the same database, the same migrations. `npm run api` / `npm run
worker` run them directly; `ecosystem.config.cjs` has the split apps ready to uncomment. An
API-only process's `/ready` and `/v1/stats` report worker liveness and in-flight count from the
database (`worker_heartbeat`, `runs.status = 'running'`) instead of an in-process `Worker` object —
the `sinceStart` counters, being inherently per-process, report `null` there rather than a
misleading zero.

## Lease ownership and scaling model

Every claimed run gets a fencing token (`owner_token`) and a lease (`lease_until`), not just a
status column. A worker renews the lease every `HEARTBEAT_MS` while a call is in flight
(`LEASE_MS`, default 30s; `HEARTBEAT_MS`, default 10s — must be well under `LEASE_MS`), so a call
taking longer than `LEASE_MS` never loses its lease on its own. If a worker crashes or hangs long
enough that its lease genuinely expires, another worker (or the same one, restarted) reclaims the
run as a failed attempt — following the same retry/backoff policy as an ordinary failure, labeled
`"lease expired"` or `"interrupted by restart"` — and the fencing token means the original worker,
if it later finishes the call it no longer owns, cannot overwrite that outcome: its write is
rejected (`owner_token`/`status` no longer match), not silently accepted.

Scaling class **B — single-node stateful**, but since Stage 6 "single-node" means one HOST, not
one PROCESS: **multiple worker processes against the same `DB_PATH` are a supported topology**, not
just a configuration that happens not to corrupt data: `ecosystem.config.cjs`'s split
`atc-scheduler-worker` app can run with `instances` > 1. Claiming is atomic across processes (`BEGIN IMMEDIATE` around the whole
read-decide-write), proven with real cross-connection concurrency in
`test/lease-concurrency.test.js`, not just same-process `Promise.all`. See
[docs/READINESS.md](docs/READINESS.md) for the full contract, including exactly what a Redis-style
distributed lease would still need on top of this (nothing — SQLite's file lock already gives
every guarantee this design needs; the topology limit is one host, not one process).

## Observability

Every request already gets a `reqId` (the inbound `X-Request-Id`, replaced when over 128 characters and generated when
the caller sends none), redacted `Authorization` headers in logs, and structured run-outcome log
lines from the worker (`job`, `run`, `attempt`, `status`, `httpStatus`, `durationMs`,
`nextAttemptAt`). `atc-scheduler` also parses an inbound `traceparent`, trusted only from one
of the `TRUSTED_PROXIES` — the caller's trace-id is continued with a fresh span-id, both logged as
`traceId`/`spanId` via `@atc-web/atc-service-core`'s `registerRequestContext`. Its own outbound calls
(to job targets and to `atc-audit`) remain external/operator-configured and do not propagate
`X-Request-Id` or `traceparent` onward — see [OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md).
See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

Event publishing is observable as `events_publish_enabled`, `events_publish_total{result="published|sent|dropped|failed"}` and `events_publish_pending`.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The only state that needs to survive a disk loss is the SQLite file at `DB_PATH` (jobs and run
history), including its `-wal`/`-shm` sidecars while the process is live. Use `stack backup`/
`stack restore` from the workspace root (see `atc-stack/docs/UPGRADE.md`) to snapshot and restore this
consistently alongside the rest of the stack — it uses `VACUUM INTO` against the live file, so
stopping the process first is not required. Restoring means stopping the process, replacing the
file, and starting again — `Database` runs its migration check on open, so a slightly older backup
catches up automatically. On every start, before applying a pending migration to an existing
database, the service itself also snapshots the file to `DB_PATH.pre-v<N>-<timestamp>` (directory
overridable with `DB_BACKUP_DIR`) — a manual last resort if `stack restore` is unavailable.
`atc-scheduler`'s tables are self-contained; there is no cross-service data-ordering constraint to
restoring it.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade) and run the previous
version of this service against it. See [docs/READINESS.md](docs/READINESS.md) for the full
contract.

## License

MIT, see [LICENSE](LICENSE).
