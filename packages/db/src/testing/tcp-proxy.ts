/**
 * A TCP proxy for db tests that can stop answering without closing (T-0278, SS-PLAT-226).
 *
 *   const proxy = await startTcpProxy(tdb.url('superuser'));
 *   const pool = createPool({ connectionString: proxy.url });
 *   proxy.freeze();   // from now on: nothing relayed in either direction, nothing closed
 *   await proxy.close();
 *
 * freeze() reproduces a half-open session after a network partition or a failover: the client
 * can still write (the kernel accepts the bytes), but no byte and no FIN ever comes back, so a
 * graceful client.end() waits for a 'close' that only the kernel's retransmission timeout
 * (about 15 minutes on Linux defaults) would deliver.
 */
import net from 'node:net';

export interface TcpProxy {
  /** The upstream connection string with host and port replaced by the proxy's. */
  url: string;
  /** Stops relaying bytes and FINs both ways on every current and future connection. */
  freeze(): void;
  /** Destroys every socket the proxy holds and stops listening. */
  close(): Promise<void>;
}

export async function startTcpProxy(upstreamUrl: string): Promise<TcpProxy> {
  const upstream = new URL(upstreamUrl);
  const sockets = new Set<net.Socket>();
  let frozen = false;
  const track = (s: net.Socket): void => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined); // a reset on a socket the test is tearing down
  };

  const server = net.createServer({ allowHalfOpen: true }, (downstream) => {
    const up = net.connect({
      host: upstream.hostname,
      port: Number(upstream.port),
      allowHalfOpen: true,
    });
    track(downstream);
    track(up);
    const relay = (from: net.Socket, to: net.Socket): void => {
      from.on('data', (chunk) => {
        if (!frozen) to.write(chunk);
      });
      from.on('end', () => {
        if (!frozen) to.end();
      });
    };
    relay(downstream, up);
    relay(up, downstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const url = new URL(upstreamUrl);
  url.hostname = '127.0.0.1';
  url.port = String(port);

  return {
    url: url.toString(),
    freeze: () => {
      frozen = true;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
