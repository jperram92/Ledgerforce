/**
 * createPool — a pg.Pool whose end() resolves only once every connection has really closed
 * (T-0247, RQ-0203).
 *
 * pg-pool's own end() calls client.end() on each idle client and resolves in the same tick, while
 * every socket is still open (the client has only written Terminate). Code that stops a cluster,
 * drops a database or restores into it right after `await db.destroy()` then races the server:
 * on fast shutdown or DROP DATABASE ... WITH (FORCE) it terminates the still-open session with
 * 57P01, the pool's idle listener re-emits that as a pool 'error', and with no listener it is an
 * uncaught exception. Here end() additionally waits for each client's 'end' event, and an error
 * on a connection that end() is closing is expected (the session is being discarded either way).
 * Errors on idle connections *outside* end() are untouched: they reach the pool's 'error' event
 * exactly as before, so nothing is swallowed.
 */
import pg from 'pg';

class DrainingPool extends pg.Pool {
  readonly #open = new Set<pg.PoolClient>();

  constructor(config: pg.PoolConfig) {
    super(config);
    this.on('connect', (client) => {
      this.#open.add(client);
      client.once('end', () => this.#open.delete(client));
    });
  }

  override end(): Promise<void>;
  override end(callback: () => void): void;
  override end(callback?: () => void): Promise<void> | void {
    const done = this.#drain();
    if (callback === undefined) return done;
    void done.then(callback, callback);
  }

  async #drain(): Promise<void> {
    // A session the server terminates while we close it (57P01 on shutdown, FORCE drop) is the
    // outcome we are already producing; pg-pool removes that client itself.
    this.on('error', () => undefined);
    await super.end();
    await Promise.all(
      [...this.#open].map((c) => new Promise<void>((resolve) => c.once('end', () => resolve()))),
    );
  }
}

export function createPool(config: pg.PoolConfig): pg.Pool {
  return new DrainingPool(config);
}
