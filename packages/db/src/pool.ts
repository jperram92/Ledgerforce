/**
 * createPool — a pg.Pool whose end() closes its connections before it resolves, within a bound
 * (T-0247, T-0278, RQ-0203).
 *
 * Shutdown. pg-pool's own end() calls client.end() on each idle client and resolves in the same
 * tick, while every socket is still open (the client has only written Terminate). Code that stops
 * a cluster, drops a database or restores into it right after `await db.destroy()` then races the
 * server. Here end() also waits for each client's 'end' event, but at most `endTimeoutMs`
 * (default 5 s): a peer that never answers the FIN (partition, half-open session after failover,
 * hung proxy) would otherwise hold it for the kernel's retransmission timeout (~15 min). After
 * the bound it destroys the remaining sockets (idle or still checked out) and logs how many at
 * warn. While end() runs, one pool 'error' listener (added once, removed when end() resolves)
 * logs errors on connections it is closing at debug, with SQLSTATE and severity only: those
 * sessions are being discarded either way. A second end() returns the first drain; the callback
 * form receives the drain's error, if any.
 *
 * Errors on idle connections *outside* end() are untouched: they reach the pool's 'error' event
 * exactly as pg-pool emits them (and throw if nobody listens).
 */
import pg from 'pg';

export const DEFAULT_END_TIMEOUT_MS = 5_000;

/** Structured log sink; fields never carry a connection string or a password. */
export interface PoolLogger {
  debug(message: string, fields: Record<string, unknown>): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

/** The default sink: one console line per event, fields as JSON. */
export const consolePoolLogger: PoolLogger = {
  debug: (message, fields) => console.debug(`pg pool: ${message} ${JSON.stringify(fields)}`),
  warn: (message, fields) => console.warn(`pg pool: ${message} ${JSON.stringify(fields)}`),
};

export interface CreatePoolOptions {
  /** How long end() waits for connections to close before destroying them. Default 5 s. */
  endTimeoutMs?: number;
  /** Where shutdown events go. Default: consolePoolLogger. */
  logger?: PoolLogger;
}

/** SQLSTATE, severity and message only: never the client, its config or a connection string. */
function errorFields(error: unknown): Record<string, unknown> {
  const e = error as { code?: unknown; severity?: unknown; message?: unknown };
  return {
    code: typeof e.code === 'string' ? e.code : null,
    severity: typeof e.severity === 'string' ? e.severity : null,
    message: typeof e.message === 'string' ? e.message : String(error),
  };
}

function streamOf(client: pg.PoolClient): { destroy(): void } {
  return (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream;
}

/** A pg.Pool; only end() differs (see the header). */
export class DrainingPool extends pg.Pool {
  readonly #open = new Set<pg.PoolClient>();
  readonly #endTimeoutMs: number;
  readonly #logger: PoolLogger;
  #draining: Promise<void> | undefined;

  /** Errors on connections end() is closing: expected, logged at debug. */
  readonly #onShutdownError = (error: unknown): void => {
    this.#logger.debug('pool connection error during end()', errorFields(error));
  };

  constructor(config: pg.PoolConfig, options: CreatePoolOptions) {
    super(config);
    this.#endTimeoutMs = options.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS;
    this.#logger = options.logger ?? consolePoolLogger;
    this.on('connect', (client) => {
      this.#open.add(client);
      client.once('end', () => this.#open.delete(client));
    });
  }

  override end(): Promise<void>;
  override end(callback: (err?: Error) => void): void;
  override end(callback?: (err?: Error) => void): Promise<void> | void {
    this.#draining ??= this.#drain();
    if (callback === undefined) return this.#draining;
    this.#draining.then(
      () => callback(),
      (error: unknown) => callback(error as Error),
    );
  }

  async #drain(): Promise<void> {
    this.on('error', this.#onShutdownError);
    let timer: NodeJS.Timeout | undefined;
    try {
      const closed = (async () => {
        await super.end();
        await this.#allEnded();
      })();
      const expired = new Promise<'expired'>((resolve) => {
        timer = setTimeout(() => resolve('expired'), this.#endTimeoutMs);
      });
      if ((await Promise.race([closed, expired])) !== 'expired') return;
      // Still open after the bound: destroy the sockets. A checked-out client whose socket is
      // destroyed emits 'Connection terminated unexpectedly' on itself, so it gets a listener.
      const remaining = [...this.#open];
      for (const client of remaining) {
        if (!client.listeners('error').includes(this.#onShutdownError)) {
          client.on('error', this.#onShutdownError);
        }
        streamOf(client).destroy();
      }
      this.#logger.warn('pool end() timed out; destroyed the remaining connections', {
        destroyed: remaining.length,
        endTimeoutMs: this.#endTimeoutMs,
      });
      // pg-pool's own end() may never resolve if a destroyed client was checked out and is
      // never released; the sockets are what matter.
      closed.catch((error: unknown) => this.#onShutdownError(error));
      await this.#allEnded();
    } finally {
      clearTimeout(timer);
      this.removeListener('error', this.#onShutdownError);
    }
  }

  #allEnded(): Promise<void> {
    return Promise.all(
      [...this.#open].map((c) => new Promise<void>((resolve) => c.once('end', () => resolve()))),
    ).then(() => undefined);
  }
}

export function createPool(config: pg.PoolConfig, options: CreatePoolOptions = {}): DrainingPool {
  return new DrainingPool(config, options);
}
