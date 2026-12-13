/** @typedef {import('../db.js').Database} Database */

/** Service-wide key/value switches shared by every process on the same database (the pause-all state). */
export class StateStore {
  static PAUSE = 'pause';

  /** @param {Database} db */
  constructor(db) {
    this.stmt = {
      get: db.prepare('SELECT value FROM scheduler_state WHERE key = ?'),
      set: db.prepare('INSERT INTO scheduler_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
      delete: db.prepare('DELETE FROM scheduler_state WHERE key = ?'),
    };
  }

  /** @template T @param {string} key @returns {T|null} */
  get(key) {
    const row = /** @type {{ value: string }|undefined} */ (this.stmt.get.get(key));
    return row === undefined ? null : JSON.parse(row.value);
  }

  /** @param {string} key @param {unknown} value */
  set(key, value) {
    this.stmt.set.run(key, JSON.stringify(value));
  }

  /** @param {string} key */
  delete(key) {
    return Number(this.stmt.delete.run(key).changes) > 0;
  }
}
