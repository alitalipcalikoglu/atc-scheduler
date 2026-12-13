import { Signer as CoreSigner } from '@atc-web/atc-service-core/http';

/**
 * HMAC-SHA256 request signing. Header value is `t=<unix seconds>,v2=<hex>` where
 * `v2 = HMAC(secret, "<t>.<METHOD>\n<path and query>\n<raw body>")`; the body is the empty string
 * for requests without one. Binding method and path means a signature captured on one route cannot
 * be replayed against another within the timestamp tolerance. Receivers use {@link verify} with the
 * raw body bytes they received and the method and path of the request. Thin, single-secret wrapper
 * over service-core's `Signer` (which generalizes to secret rotation); this service has never
 * needed rotation, so the instance API here still takes exactly one secret.
 */
export class Signer {
  static HEADER = 'x-scheduler-signature';

  /** @param {string} secret */
  constructor(secret) {
    this.secrets = [secret];
  }

  /**
   * @param {string} body
   * @param {number} timestamp Unix seconds.
   * @param {{ method: string, path: string }} scope The request's method and path (with query).
   */
  sign(body, timestamp, scope) {
    return CoreSigner.sign(body, timestamp, this.secrets, scope);
  }

  /**
   * @param {string} body
   * @param {string} header
   * @param {{ toleranceSec?: number, now?: number, scope: { method: string, path: string } }} opts
   */
  verify(body, header, opts) {
    return CoreSigner.verify(this.secrets, body, header, opts);
  }

  /** The signed path of a target URL: path and query, without scheme or host. @param {URL|string} url */
  static pathOf(url) {
    const u = typeof url === 'string' ? new URL(url) : url;
    return `${u.pathname}${u.search}`;
  }
}
