# Audit events

Set both variables to forward events to the audit service (repository `atc-audit`); leave both empty to keep the service silent:

```
AUDIT_URL=http://10.0.0.5:3005
AUDIT_API_KEY=<the scheduler key from AUDIT_API_KEYS, role write>
```

The key id becomes the event `source` on the audit side. Events are buffered in memory (up to 5 000), flushed every 2 seconds in batches of 200, retried with backoff and idempotent ids, and kept while the audit service refuses the key or cannot be reached; only events it finds invalid are dropped, with a log line. A request is never slowed down or failed by auditing.

## Actions

One event per completed write request, `outcome: "success"` for 2xx, `outcome: "denied"` when the key's role refused it (403). Failed validations and other errors are not audit events.

| Action | Request |
|---|---|
| `atc-scheduler.job.create` | `POST /v1/jobs` |
| `atc-scheduler.job.update` | `PATCH /v1/jobs/:name` |
| `atc-scheduler.job.delete` | `DELETE /v1/jobs/:name` |
| `atc-scheduler.job.run` | `POST /v1/jobs/:name/run` |
| `atc-scheduler.run.cancel` | `POST /v1/runs/:id/cancel` (meta `status`: `cancelled`, or `running` when the worker still has to abort) |
| `atc-scheduler.pause.set` | `POST /v1/pause` (meta `until`) |
| `atc-scheduler.pause.clear` | `DELETE /v1/pause` |

## Event shape

```json
{
  "id": "0f1a…",
  "at": "2026-09-17T10:00:00.000Z",
  "action": "atc-scheduler.job.create",
  "outcome": "success",
  "actor": { "type": "apikey", "id": "atc-console" },
  "target": { "type": "…", "id": "…" },
  "ip": "203.0.113.7",
  "userAgent": "…",
  "requestId": "…",
  "meta": { "…": "…" }
}
```

`meta` carries the request patch or a summary (counts) where useful; secrets never appear in it. For `atc-scheduler.job.update` the patch's `target` keeps only `url`, `method` and the header names: header values and the target body can hold credentials and are not forwarded. Query the audit service by `source=atc-scheduler`, `actionPrefix=atc-scheduler.` or by target to reconstruct what happened to an entity.
