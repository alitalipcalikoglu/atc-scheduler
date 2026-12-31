import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { FLAGS_TOKEN, testEnv } from './helpers.js';

test('Config: defaults, key roles, target keys', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['console', 'admin'], ['dashboard', 'read'], ['deployer', 'write'], ['ops', 'readwrite']]);
  assert.deepEqual([...c.targetKeys], [['flags', { secret: FLAGS_TOKEN, origins: ['https://api.example'] }]]);
  assert.equal(c.defaultTimezone, 'UTC');
  assert.equal(c.workerConcurrency, 8);
  assert.equal(c.defaultTimeoutMs, 30_000);
  assert.deepEqual(c.targetAllowedHosts, ['127.0.0.1', 'api.example']);
  assert.ok(Object.isFrozen(c));
  assert.equal(Config.fromEnv(testEnv({ TARGET_KEYS: '' })).targetKeys.size, 0);
  assert.equal(Config.fromEnv(testEnv({ DEFAULT_TIMEZONE: 'Europe/Istanbul' })).defaultTimezone, 'Europe/Istanbul');
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ SCHEDULER_API_KEYS: '' }, /SCHEDULER_API_KEYS is required/);
  bad({ SCHEDULER_API_KEYS: 'a:short' }, /at least 32/);
  bad({ SCHEDULER_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ SIGNING_SECRET: 'short' }, /SIGNING_SECRET must be at least 32/);
  bad({ TARGET_KEYS: 'flags' }, /at least 16/);
  bad({ TARGET_KEYS: `flags:${'x'.repeat(20)}` }, /must end with where the key may be sent/);
  for (const o of ['https://a.example/v1', 'https://u:p@a.example', 'https://a.example+ftp://b.example', 'https://']) bad({ TARGET_KEYS: `flags:${'x'.repeat(20)}@${o}` }, /must be an origin/);
  assert.deepEqual(Config.fromEnv(testEnv({ TARGET_KEYS: `a:${'x'.repeat(16)}@y@https://A.example:443+http://10.0.0.7:3007/` })).targetKeys.get('a'), { secret: `${'x'.repeat(16)}@y`, origins: ['https://a.example', 'http://10.0.0.7:3007'] });
  bad({ TARGET_KEYS: `flags:${'x'.repeat(20)}@https://a.example,flags:${'y'.repeat(20)}@https://a.example` }, /listed twice/);
  bad({ TARGET_ALLOW_PRIVATE: 'true', TARGET_ALLOWED_HOSTS: '' }, /TARGET_ALLOWED_HOSTS is required/);
  bad({ DEFAULT_TIMEZONE: 'Mars/Olympus' }, /not a known IANA timezone/);
  bad({ DEFAULT_TIMEOUT_MS: '90000', MAX_TIMEOUT_MS: '60000' }, /DEFAULT_TIMEOUT_MS must be <= MAX_TIMEOUT_MS/);
  bad({ WORKER_CONCURRENCY: '0' }, />= 1/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
});

test('Config: 0 < HEARTBEAT_MS < LEASE_MS invariant (Stage 6.2)', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ HEARTBEAT_MS: '5000', LEASE_MS: '5000' }, /HEARTBEAT_MS must be less than LEASE_MS/);
  bad({ HEARTBEAT_MS: '6000', LEASE_MS: '5000' }, /HEARTBEAT_MS must be less than LEASE_MS/);
  bad({ HEARTBEAT_MS: '0' }, /HEARTBEAT_MS must be >= 250/);
  bad({ LEASE_MS: '0' }, /LEASE_MS must be >= 2000/);
  const c = Config.fromEnv(testEnv({ HEARTBEAT_MS: '1000', LEASE_MS: '5000' }));
  assert.equal(c.heartbeatMs, 1_000);
  assert.equal(c.leaseMs, 5_000);
});

test('Config: externalCallCeilingMs < drainMs < forceExitMs across the whole MAX_TIMEOUT_MS range (Stage 6.2)', () => {
  for (const maxTimeoutMs of [1_000, 60_000, 600_000]) {
    const c = Config.fromEnv(testEnv({ DEFAULT_TIMEOUT_MS: String(Math.min(1_000, maxTimeoutMs)), MAX_TIMEOUT_MS: String(maxTimeoutMs) }));
    assert.equal(c.externalCallCeilingMs, maxTimeoutMs);
    assert.equal(c.drainMs, maxTimeoutMs + 5_000);
    assert.equal(c.forceExitMs, maxTimeoutMs + c.auditDrainMs + 10_000);
    assert.equal(c.auditDrainMs, 5_000);
    assert.ok(c.externalCallCeilingMs < c.drainMs && c.drainMs < c.forceExitMs);
  }
});

test('Config: WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY come together', () => {
  assert.equal(Config.fromEnv(testEnv()).webhookOut, null);
  assert.equal(Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'http://h:3009/', WEBHOOK_OUT_API_KEY: 'k' })).webhookOut?.url, 'http://h:3009');
  assert.throws(() => Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'http://h' })), ConfigError);
});

test('contract: outbound URLs are https unless ALLOW_INSECURE_URLS=true; PORT 0 only with ALLOW_EPHEMERAL_PORT; admin is a role', () => {
  const strict = { ...testEnv(), ALLOW_INSECURE_URLS: '', ALLOW_EPHEMERAL_PORT: '', PORT: '3008' };
  assert.throws(() => Config.fromEnv({ ...strict, WEBHOOK_OUT_URL: 'http://h:3009', WEBHOOK_OUT_API_KEY: 'k' }), /ALLOW_INSECURE_URLS/);
  assert.equal(Config.fromEnv({ ...strict, WEBHOOK_OUT_URL: 'https://h:3009/', WEBHOOK_OUT_API_KEY: 'k' }).webhookOut?.url, 'https://h:3009');
  assert.throws(() => Config.fromEnv({ ...strict, PORT: '0' }), /ALLOW_EPHEMERAL_PORT/);
  assert.deepEqual(Config.fromEnv({ ...strict, SCHEDULER_API_KEYS: `ops:${'z'.repeat(40)}:admin` }).apiKeys.map((k) => k.role), ['admin']);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
