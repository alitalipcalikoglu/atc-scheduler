import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { NetGuard } from '@atc-web/atc-service-core/http';
import { HttpCaller } from '../src/net/http-caller.js';

/** A receiver counting requests, and a caller whose DNS answers 127.0.0.1 only after `delayMs`. @param {number} delayMs */
async function slowDns(delayMs) {
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.writeHead(200).end('ok'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), delayMs)));
  const guard = new NetGuard({ allowHttp: true, allowPrivate: true, allowedHosts: ['jobs.example'], lookup });
  const caller = new HttpCaller({ signingSecret: 's'.repeat(32), guard, targetKeys: new Map() });
  /** @type {import('../src/types.js').Target} */
  const target = /** @type {any} */ ({ url: `http://jobs.example:${port}/run`, method: 'POST', headers: {}, body: { a: 1 } });
  return { caller, target, hits: () => hits, close: () => server.close() };
}

test('HttpCaller: a DNS lookup that outlives the job timeout fails with retryable TIMEOUT at the deadline and sends nothing', async () => {
  const s = await slowDns(600);
  try {
    const started = performance.now();
    await assert.rejects(s.caller.call({ job: 'j', run: 'r1', attempt: 1, target: s.target, targetKey: null, timeoutMs: 150 }), (/** @type {any} */ e) => e.code === 'TIMEOUT' && e.retryable === true && e.statusCode === 504);
    const took = performance.now() - started;
    assert.ok(took >= 140 && took < 500, `ended at the 150 ms budget, took ${Math.round(took)} ms`);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(s.hits(), 0);
  } finally {
    s.close();
  }
});

test('HttpCaller: an operator cancel during the DNS lookup ends the call at once as CANCELLED', async () => {
  const s = await slowDns(600);
  try {
    const control = new AbortController();
    setTimeout(() => control.abort(), 50);
    const started = performance.now();
    await assert.rejects(s.caller.call({ job: 'j', run: 'r1', attempt: 1, target: s.target, targetKey: null, timeoutMs: 5000, signal: control.signal }), (/** @type {any} */ e) => e.code === 'CANCELLED' && e.retryable === false);
    assert.ok(performance.now() - started < 400);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(s.hits(), 0);
  } finally {
    s.close();
  }
});

test('HttpCaller: a lookup inside the budget leaves the rest to the request, which is delivered', async () => {
  const s = await slowDns(20);
  try {
    const out = await s.caller.call({ job: 'j', run: 'r1', attempt: 1, target: s.target, targetKey: null, timeoutMs: 1000 });
    assert.equal(out.httpStatus, 200);
    assert.equal(s.hits(), 1);
  } finally {
    s.close();
  }
});
