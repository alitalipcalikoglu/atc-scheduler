import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTarget, parseTrustedProxies } from '@atc-web/atc-service-core/config';
import { WebhookOutClient } from '@atc-web/atc-service-core/events';
import { CronExpression } from './domain/cron.js';

/** @typedef {import('./types.js').TargetKey} TargetKey */
/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;
  static ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

  // Stage 6.2: single source of truth for the two shutdown-timer margins, so `application.js`
  // never re-derives this arithmetic by hand (that duplication is exactly how notify's Stage 6.1
  // forceExitMs bug happened). `externalCallCeilingMs < drainMs < forceExitMs` holds unconditionally
  // for any valid MAX_TIMEOUT_MS — the margins are fixed, not operator-configurable — so there is no
  // invalid combination for config validation to reject here; `test/config.test.js` locks the
  // ordering in instead.
  static DRAIN_MARGIN_MS = 5_000;
  static FORCE_EXIT_MARGIN_MS = 10_000;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustedProxies = v.trustedProxies;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.webhookOut = v.webhookOut;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.signingSecret = v.signingSecret;
    this.targetKeys = v.targetKeys;
    this.targetAllowHttp = v.targetAllowHttp;
    this.targetAllowPrivate = v.targetAllowPrivate;
    this.targetAllowedHosts = v.targetAllowedHosts;
    this.defaultTimezone = v.defaultTimezone;
    this.workerConcurrency = v.workerConcurrency;
    this.pollMs = v.pollMs;
    this.defaultTimeoutMs = v.defaultTimeoutMs;
    this.maxTimeoutMs = v.maxTimeoutMs;
    this.maxRetries = v.maxRetries;
    this.maxBackoffSec = v.maxBackoffSec;
    this.maxBodyBytes = v.maxBodyBytes;
    this.runRetentionDays = v.runRetentionDays;
    this.rateLimitMax = v.rateLimitMax;
    this.leaseMs = v.leaseMs;
    this.heartbeatMs = v.heartbeatMs;
    this.misfireThresholdMs = v.misfireThresholdMs;
    this.maxCatchUp = v.maxCatchUp;
    this.defaultDisableAfterFailures = v.defaultDisableAfterFailures;
    Object.freeze(this);
  }

  /** The worst-case duration of one external call this process makes — what shutdown timers are sized against. */
  get externalCallCeilingMs() { return this.maxTimeoutMs; }

  /** Bound on `Worker#stop()`'s own wait for in-flight runs. */
  get drainMs() { return this.externalCallCeilingMs + Config.DRAIN_MARGIN_MS; }

  /** Process-wide force-exit backstop; strictly greater than {@link drainMs} plus the audit drain budget (`AUDIT_DRAIN_MS`). */
  get forceExitMs() { return this.externalCallCeilingMs + this.auditDrainMs + Config.FORCE_EXIT_MARGIN_MS; }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);

    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    const signingSecret = r.required('SIGNING_SECRET');
    if (signingSecret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`SIGNING_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);

    const target = parseTarget(r);

    const defaultTimezone = r.optional('DEFAULT_TIMEZONE') || 'UTC';
    if (!CronExpression.isTimezone(defaultTimezone)) throw new ConfigError(`DEFAULT_TIMEZONE "${defaultTimezone}" is not a known IANA timezone`);

    const defaultTimeoutMs = r.integer('DEFAULT_TIMEOUT_MS', 30_000, { min: 1_000 });
    // Bounded (Stage 6): ecosystem.config.cjs's kill_timeout is a static value derived from this
    // ceiling. An unbounded MAX_TIMEOUT_MS could let an operator configure a single call longer
    // than PM2 would ever wait during shutdown, silently defeating the graceful-drain design.
    const maxTimeoutMs = r.integer('MAX_TIMEOUT_MS', 60_000, { min: 1_000, max: 600_000 });
    if (defaultTimeoutMs > maxTimeoutMs) throw new ConfigError('DEFAULT_TIMEOUT_MS must be <= MAX_TIMEOUT_MS');

    // Stage 6: lease ownership. heartbeatMs must stay well under leaseMs — it's the number of
    // renewals a claim gets before the lease would lapse on its own; requiring strictly less (not
    // just "different") catches the degenerate case where a single missed heartbeat (event loop
    // stall, DB busy) would already be enough to lose the lease.
    const leaseMs = r.integer('LEASE_MS', 30_000, { min: 2_000, max: 300_000 });
    const heartbeatMs = r.integer('HEARTBEAT_MS', 10_000, { min: 250 });
    if (heartbeatMs >= leaseMs) throw new ConfigError('HEARTBEAT_MS must be less than LEASE_MS');

    return new Config({
      port: r.port('PORT', 3008),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustedProxies: parseTrustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      webhookOut: WebhookOutClient.parseEnv(r),
      bodyLimit: r.integer('BODY_LIMIT', 65_536, { min: 1_024 }),
      dbPath: r.optional('DB_PATH') || './data/scheduler.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys: Config.#parseApiKeys(r.required('SCHEDULER_API_KEYS')),
      signingSecret,
      targetKeys: Config.#parseTargetKeys(r.optional('TARGET_KEYS')),
      targetAllowHttp: target.allowHttp,
      targetAllowPrivate: target.allowPrivate,
      targetAllowedHosts: target.allowedHosts,
      defaultTimezone,
      workerConcurrency: r.integer('WORKER_CONCURRENCY', 8, { min: 1, max: 64 }),
      pollMs: r.integer('POLL_MS', 1_000, { min: 100, max: 60_000 }),
      defaultTimeoutMs,
      maxTimeoutMs,
      maxRetries: r.integer('MAX_RETRIES', 10, { min: 0, max: 100 }),
      maxBackoffSec: r.integer('MAX_BACKOFF_SEC', 3_600, { min: 1 }),
      maxBodyBytes: r.integer('MAX_BODY_BYTES', 16_384, { min: 64 }),
      runRetentionDays: r.integer('RUN_RETENTION_DAYS', 30, { min: 1 }),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      leaseMs,
      heartbeatMs,
      // A firing later than this is a misfire (worker down, paused); below it is ordinary poll latency.
      misfireThresholdMs: r.integer('MISFIRE_THRESHOLD_MS', 60_000, { min: 1_000, max: 86_400_000 }),
      maxCatchUp: r.integer('MAX_CATCH_UP', 10, { min: 1, max: 1_000 }),
      defaultDisableAfterFailures: r.integer('DEFAULT_DISABLE_AFTER_FAILURES', 0, { min: 0, max: 1_000 }),
    });
  }

  /**
   * Parse `id:secret[:role]`. Role defaults to `readwrite`.
   * @param {string} raw
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw) {
    return parseApiKeys(raw, 'SCHEDULER_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role }) => ({ id, secret, role: /** @type {KeyRole} */ (role) }));
  }

  /**
   * Parse `name:secret@origin[+origin…],…`: bearer tokens for the services jobs call, each with the
   * only places it may be sent to. A job names one; the secret itself never leaves the process
   * environment, and whoever may write jobs cannot have it sent elsewhere.
   * @param {string} raw
   * @returns {Map<string, TargetKey>}
   */
  static #parseTargetKeys(raw) {
    /** @type {Map<string, TargetKey>} */
    const keys = new Map();
    for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
      const i = entry.indexOf(':');
      const name = i === -1 ? entry : entry.slice(0, i);
      const rest = i === -1 ? '' : entry.slice(i + 1);
      const at = rest.search(/@https?:\/\//);
      const secret = at === -1 ? rest : rest.slice(0, at);
      if (!Config.ID_PATTERN.test(name)) throw new ConfigError(`TARGET_KEYS name "${name}" must match [A-Za-z0-9_-]{1,64}`);
      if (secret.length < 16) throw new ConfigError(`TARGET_KEYS secret for "${name}" must be at least 16 characters`);
      if (keys.has(name)) throw new ConfigError(`TARGET_KEYS name "${name}" is listed twice`);
      if (at === -1) throw new ConfigError(`TARGET_KEYS entry "${name}" must end with where the key may be sent, e.g. ${name}:<secret>@https://api.example`);
      const origins = rest.slice(at + 1).split('+').map((o) => {
        const url = URL.canParse(o) ? new URL(o) : null;
        if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new ConfigError(`TARGET_KEYS entry "${name}": every place must be an origin (scheme, host and port, no path)`);
        return url.origin;
      });
      keys.set(name, { secret, origins });
    }
    return keys;
  }
}
