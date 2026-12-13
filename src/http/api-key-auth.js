import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { SchedulerError } from '../domain/errors.js';

/** @typedef {import('../types.js').ApiKey} ApiKey */

/** Bearer API-key authentication with read/write roles. Thin wrapper over service-core's `ApiKeyAuth`. */
export class ApiKeyAuth {
  /** @param {ApiKey[]} apiKeys */
  constructor(apiKeys) {
    this.core = new CoreApiKeyAuth(apiKeys);
  }

  /** Fastify `onRequest` hook. */
  get hook() {
    return this.core.hook;
  }

  /**
   * Route-level guard on role, registered as `preValidation` so a key without the role gets 403 before
   * the body is validated. Core `GRANTS`: `admin` and `readwrite` satisfy both `read` and `write`;
   * only `admin` satisfies `admin` (the pause-all switch).
   * @param {'read'|'write'|'admin'} need
   */
  static require(need) {
    return CoreApiKeyAuth.require(need, {
      roleOf: (request) => /** @type {any} */ (request).apiKey?.role,
      makeError: (n) => new SchedulerError('FORBIDDEN', `this API key has no ${n} access`),
    });
  }

  /**
   * @param {string} secret Presented secret.
   * @returns {ApiKey|undefined} Matching key.
   */
  identify(secret) {
    return /** @type {ApiKey|undefined} */ (/** @type {any} */ (this.core.identify(secret)));
  }
}
