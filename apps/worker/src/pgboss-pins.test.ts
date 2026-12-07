/**
 * SS-PLAT-322 (T-0359; T-0331 security review LOW 2, DL-1411, DL-1425): the start-up pg-boss pin
 * check is bounded. A database that accepts the TCP connection and never answers (a dropped or
 * half-open connection, a stuck proxy) made checkPgBossPins wait for the kernel's timeouts
 * (about 2 min to connect, about 15 min on a half-open socket), delaying worker and scheduler
 * start. The check now gives up within its bound, logs one line, returns null and does not throw.
 *
 * The "database" here is a local TCP listener: one that accepts and never replies, and one that
 * completes the startup handshake (AuthenticationOk, ReadyForQuery) and then never answers a
 * query. The second also records the startup parameters the client sent, which is how the
 * statement_timeout the real server enforces is checked.
 *
 * Time is driven with fake setTimeout (apps/worker/AGENTS.md: no sleep-based waits): the check is
 * still waiting 1 ms before its bound and has settled once the bound has passed. The only real
 * timer is the short guard in `settled()` that reports a promise as still waiting.
 */
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkPgBossPins,
  PIN_CHECK_CONNECT_TIMEOUT_MS,
  PIN_CHECK_QUERY_TIMEOUT_MS,
  PIN_CHECK_STATEMENT_TIMEOUT_MS,
  pinCheckClientConfig,
} from './pgboss-pins.ts';

interface FakeServer {
  url: string;
  startup: Promise<Record<string, string>>;
  close: () => Promise<void>;
}

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

const servers: FakeServer[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** Starts a listener; `handshake` decides whether it answers the startup message. */
async function fakeServer(handshake: boolean): Promise<FakeServer> {
  const sockets = new Set<net.Socket>();
  let gotStartup: (params: Record<string, string>) => void = () => undefined;
  const startup = new Promise<Record<string, string>>((resolve) => {
    gotStartup = resolve;
  });
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk) => {
      if (started) return; // every later message (the query) is never answered
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
      started = true;
      const fields = buf
        .subarray(8, buf.readInt32BE(0) - 1)
        .toString('utf8')
        .split('\0');
      const params: Record<string, string> = {};
      for (let i = 0; i + 1 < fields.length; i += 2) params[fields[i] ?? ''] = fields[i + 1] ?? '';
      gotStartup(params);
      if (!handshake) return;
      const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]); // 'R' AuthenticationOk
      const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]); // 'Z' ReadyForQuery, idle
      socket.write(Buffer.concat([authOk, ready]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `postgres://lf_app:unused@127.0.0.1:${port}/ledgerforce`,
    startup,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The promise's value, or 'still waiting' when it has not settled within a short real guard. */
async function settled<T>(p: Promise<T>, guardMs = 500): Promise<T | 'still waiting'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'still waiting'>((resolve) => {
    timer = realSetTimeout(() => resolve('still waiting'), guardMs);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    realClearTimeout(timer);
  }
}

/** Runs the check against the server with fake timers; resolves, with the check's promise
 * wrapped (so it is not adopted), once the server has the startup message. */
async function startCheck(
  server: FakeServer,
  lines: string[],
): Promise<{ check: ReturnType<typeof checkPgBossPins> }> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const check = checkPgBossPins(server.url, (l) => lines.push(l));
  await server.startup;
  return { check };
}

describe('SS-PLAT-322 the start-up pg-boss pin check gives up within its bound [T-0359]', () => {
  it('SS-PLAT-322 the bounds are about five seconds, and the client keeps the socket alive [T-0359]', () => {
    expect(PIN_CHECK_CONNECT_TIMEOUT_MS).toBe(5_000);
    expect(PIN_CHECK_STATEMENT_TIMEOUT_MS).toBe(5_000);
    // The client-side bound is just above the server's, so a live server's own error wins.
    expect(PIN_CHECK_QUERY_TIMEOUT_MS).toBe(6_000);
    expect(pinCheckClientConfig('postgres://h/db')).toMatchObject({
      connectionString: 'postgres://h/db',
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
      query_timeout: 6_000,
      keepAlive: true,
    });
  });

  it('SS-PLAT-322 a server that accepts and never replies: still waiting 1 ms before the connect bound, then one line and null [T-0359]', async () => {
    const server = await fakeServer(false);
    servers.push(server);
    const lines: string[] = [];
    const { check } = await startCheck(server, lines);
    await vi.advanceTimersByTimeAsync(PIN_CHECK_CONNECT_TIMEOUT_MS - 1);
    expect(await settled(check)).toBe('still waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled(check)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^pg-boss search_path check failed: /);
  });

  it('SS-PLAT-322 a server that completes the handshake and never answers the query: still waiting 1 ms before the query bound, then one line and null; statement_timeout was sent [T-0359]', async () => {
    const server = await fakeServer(true);
    servers.push(server);
    const lines: string[] = [];
    const { check } = await startCheck(server, lines);
    expect(await server.startup).toMatchObject({ user: 'lf_app', statement_timeout: '5000' });
    // The handshake completes (connect timer cleared) and the query is sent; it is never answered.
    expect(await settled(check)).toBe('still waiting');
    await vi.advanceTimersByTimeAsync(PIN_CHECK_QUERY_TIMEOUT_MS - 1);
    expect(await settled(check)).toBe('still waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled(check)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^pg-boss search_path check failed: /);
  });
});
