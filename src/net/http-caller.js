import { CallError, HttpCaller as CoreHttpCaller, Signer } from '@atc-web/atc-service-core/http';

/** @typedef {import('@atc-web/atc-service-core/http').NetGuard} NetGuard */
/** @typedef {import('../types.js').Target} Target */
/** @typedef {import('../types.js').CallResult} CallResult */

export { CallError };

/**
 * Performs one job call: SSRF guard, bearer token from the named target key, HMAC signature and
 * run headers, pinned address, timeout, bounded response capture. Redirects are not followed.
 * The actual socket work (pinned-address connect, timeout, bounded response read) is
 * service-core's `HttpCaller.send()`; everything above — arbitrary method, bearer-token lookup,
 * scheduler's own signature/headers — is this service's own delivery policy, not generic infra.
 *
 * Signature: `X-Scheduler-Signature: t=<unix seconds>,v2=<hex>`, core `Signer` over the method, the
 * target's path and query, and the raw body (the empty string without one), keyed by `SIGNING_SECRET`.
 */
export class HttpCaller {
  static USER_AGENT = 'atc-scheduler/1.0';
  static SIGNATURE_HEADER = 'x-scheduler-signature';

  /**
   * @param {object} opts
   * @param {string} opts.signingSecret `SIGNING_SECRET`, the key of the request signature.
   * @param {NetGuard} opts.guard
   * @param {Map<string, string>} opts.targetKeys
   * @param {() => number} [opts.now]
   */
  constructor({ signingSecret, guard, targetKeys, now = Date.now }) {
    this.secrets = [signingSecret];
    this.guard = guard;
    this.targetKeys = targetKeys;
    this.now = now;
  }

  /**
   * @param {{ job: string, run: string, attempt: number, target: Target, targetKey: string|null, timeoutMs: number, signal?: AbortSignal }} call
   *   `signal`: an operator's cancel; aborting it destroys the request and rejects with code `CANCELLED`.
   *   `timeoutMs` bounds the whole call: the address lookup races it (code `TIMEOUT` when the resolver
   *   does not answer in time, nothing sent) and whatever the lookup took is taken from the request.
   * @returns {Promise<CallResult>} 2xx outcome; rejects with {@link CallError} otherwise.
   */
  async call({ job, run, attempt, target, targetKey, timeoutMs, signal }) {
    const started = performance.now();
    /** @type {import('@atc-web/atc-service-core/http').VettedTarget} */
    let vetted;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      vetted = await this.guard.resolve(target.url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    } catch (err) {
      const e = /** @type {{ code?: string, message: string, retryable?: boolean }} */ (err);
      if (e.code === 'ABORTED') throw new CallError('target call cancelled', { retryable: false, code: 'CANCELLED' });
      throw new CallError(e.message, { retryable: e.retryable === true, code: e.code });
    }
    const left = Math.floor(timeoutMs - (performance.now() - started));
    if (left <= 0) throw new CallError(`target: the address lookup used the ${timeoutMs} ms budget`, { retryable: true, code: 'TIMEOUT' });
    const token = targetKey === null ? undefined : this.targetKeys.get(targetKey);
    if (targetKey !== null && token === undefined) throw new CallError(`target key "${targetKey}" is not configured`, { retryable: false, code: 'UNKNOWN_TARGET_KEY' });
    const hasBody = target.body !== undefined && target.method !== 'GET' && target.method !== 'DELETE';
    const body = hasBody ? JSON.stringify(target.body) : '';
    const now = this.now();
    /** @type {Record<string, string>} */
    const headers = {
      ...target.headers,
      accept: 'application/json, */*;q=0.5',
      'user-agent': HttpCaller.USER_AGENT,
      'x-scheduler-job': job,
      'x-scheduler-run': String(run),
      'x-scheduler-attempt': String(attempt),
      'x-scheduler-timestamp': new Date(now).toISOString(),
      [HttpCaller.SIGNATURE_HEADER]: Signer.sign(body, Math.floor(now / 1000), this.secrets, { method: target.method, path: `${vetted.url.pathname}${vetted.url.search}` }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(hasBody ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : { 'content-length': '0' }),
    };
    try {
      return await CoreHttpCaller.send(vetted, target.method, headers, body, left, 'target', { signal });
    } catch (err) {
      // The request ran on what the lookup left; the run reports the job's own timeout.
      if (err instanceof CallError && err.code === 'TIMEOUT') throw new CallError(`target timed out after ${timeoutMs}ms`, { retryable: true, code: 'TIMEOUT' });
      throw err;
    }
  }

  /** Whether a failed call with this status may succeed later. @param {number} status */
  static isRetryableStatus(status) {
    return CoreHttpCaller.isRetryableStatus(status);
  }
}
