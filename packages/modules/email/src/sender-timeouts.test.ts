/**
 * T-0470 security review L-3 (DL-1696): the invoice email holds the remittance designation for the
 * length of its SMTP send, so a dead or slow mail server must not hold it for long. The SMTP
 * transport has short connection, greeting and socket timeouts (nodemailer's defaults are minutes),
 * and a server that accepts the connection but never greets fails the send within them.
 *
 * SS-PLAT-497 (SMTP) — the transport's timeouts are set; a silent server fails the send quickly.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SMTP_TIMEOUTS, SmtpSender, smtpTransportOptions } from './sender.ts';

let silent: Server;
const sockets: Socket[] = [];
let port = 0;

beforeAll(async () => {
  // Accepts connections and never says anything (no 220 greeting).
  silent = createServer((s) => {
    sockets.push(s);
  });
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const addr = silent.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  port = addr.port;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => silent.close(() => r()));
});

describe('SS-PLAT-497 SMTP timeouts bound how long a send can hold the designation [T-0470]', () => {
  it('SS-PLAT-497 connection, greeting and socket timeouts are short and set on the transport', () => {
    expect(SMTP_TIMEOUTS.connectionTimeout).toBeLessThanOrEqual(15_000);
    expect(SMTP_TIMEOUTS.greetingTimeout).toBeLessThanOrEqual(15_000);
    expect(SMTP_TIMEOUTS.socketTimeout).toBeLessThanOrEqual(30_000);
    const o = smtpTransportOptions(new URL('smtps://mailer@smtp.example.net:465'));
    expect(o).toMatchObject(SMTP_TIMEOUTS);
  });

  it('SS-PLAT-497 a server that never greets fails the send within the greeting timeout', async () => {
    const sender = new SmtpSender(
      { url: `smtp://127.0.0.1:${String(port)}`, from: 'ar@example.test' },
      { greetingTimeout: 300 },
    );
    const started = Date.now();
    await expect(
      sender.send({ to: ['a@example.test'], subject: 'x', text: 'x' }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);
});
