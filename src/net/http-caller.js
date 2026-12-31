import { CallError, HttpCaller as CoreHttpCaller, OutboundCall, Signer } from '@atc-web/atc-service-core/http';

/** @typedef {import('@atc-web/atc-service-core/http').NetGuard} NetGuard */
/** @typedef {import('../types.js').Target} Target */
/** @typedef {import('../types.js').CallResult} CallResult */

export { CallError };

/**
 * Performs one job call: SSRF guard, bearer token from the named target key, HMAC signature and
 * run headers, pinned address, timeout, bounded response capture. Redirects are not followed.
 * The address lookup and the socket work inside one time budget are service-core's
 * `OutboundCall`; everything above — arbitrary method, bearer-token lookup,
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
   * @param {Map<string, import('../types.js').TargetKey>} opts.targetKeys  Checked again at every call: the configuration may have changed since the job was saved.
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
   *   `timeoutMs` bounds the whole call: address lookup, connect and response.
   * @returns {Promise<CallResult>} 2xx outcome; rejects with {@link CallError} otherwise.
   */
  async call({ job, run, attempt, target, targetKey, timeoutMs, signal }) {
    const key = targetKey === null ? undefined : this.targetKeys.get(targetKey);
    if (targetKey !== null && key === undefined) throw new CallError(`target key "${targetKey}" is not configured`, { retryable: false, code: 'UNKNOWN_TARGET_KEY' });
    if (key && !HttpCaller.allows(key, target.url)) throw new CallError(`target key "${targetKey}" may not be sent to ${new URL(target.url).origin}`, { retryable: false, code: 'TARGET_KEY_MISMATCH' });
    const token = key?.secret;
    const hasBody = target.body !== undefined && target.method !== 'GET' && target.method !== 'DELETE';
    const body = hasBody ? JSON.stringify(target.body) : '';
    /** Built after the address lookup: the signature carries the time of sending. @param {import('@atc-web/atc-service-core/http').VettedTarget} vetted */
    const headers = (vetted) => {
      const now = this.now();
      return {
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
    };
    return new OutboundCall({ timeoutMs, label: 'target', signal }).send(this.guard, target.url, { method: target.method, headers, body });
  }

  /** Whether `url` is one of the places a target key may be sent to. @param {import('../types.js').TargetKey} key @param {string} url */
  static allows(key, url) {
    return key.origins.includes(new URL(url).origin);
  }

  /** Whether a failed call with this status may succeed later. @param {number} status */
  static isRetryableStatus(status) {
    return CoreHttpCaller.isRetryableStatus(status);
  }
}
