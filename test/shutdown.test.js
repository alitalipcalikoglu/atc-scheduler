import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { testConfig } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight operation and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = testConfig();
  assert.equal(c.forceExitMs, 75_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(testConfig({ MAX_TIMEOUT_MS: '600000', AUDIT_DRAIN_MS: '60000' }).forceExitMs, 670_000, 'the largest values validation allows');
  assert.ok(ecosystem.kill_timeout > 670_000, 'kill_timeout covers the worst case, PM2 cannot read .env');
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});
