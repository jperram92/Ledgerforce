/**
 * SS-PLAT-410 (T-0390, RQ-0249 F5, DL-1571): the worker's SMTP settings. The URL may carry
 * credentials, so compose passes it as a file secret (`LF_SMTP_URL_FILE`, default the tracked empty
 * `secrets/none`); `LF_SMTP_FROM` is a plain variable. Both empty = email not configured; exactly one
 * = a start-up error naming the variables; errors never contain the URL or its password (Node's URL
 * parse error carries its input, RQ-0249 S9).
 */
import { describe, expect, it } from 'vitest';
import { SmtpSender, smtpConfigFromEnv } from './sender.ts';

// Built from parts so no credential-like literal is in the file (verify gate 7).
const PASSWORD = ['pw', 'sentinel', '7a1c'].join('-');
const URL_WITH_PASSWORD = `smtps://mailer:${PASSWORD}@smtp.example.net:465`;
const files: Record<string, string> = {
  '/run/secrets/smtp_url': `${URL_WITH_PASSWORD}\n`,
  '/run/secrets/none': '',
  '/run/secrets/bad_url': `smtps://mailer:${PASSWORD}@[smtp.example.net\n`,
  '/run/secrets/ftp_url': `ftp://mailer:${PASSWORD}@smtp.example.net\n`,
};
const readFile = (p: string): string => {
  const v = files[p];
  if (v === undefined) throw new Error(`ENOENT: ${p}`);
  return v;
};

/** Every way an error can reach a log: message, String(), stack, JSON and own properties. */
function leaks(error: unknown): string {
  const e = error as Error & Record<string, unknown>;
  return [e.message, String(e), e.stack ?? '', JSON.stringify(e), ...Object.values(e).map(String)]
    .join('\n');
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('SS-PLAT-410 SMTP settings from a compose file secret [T-0390]', () => {
  it('SS-PLAT-410 nothing set, or the empty placeholder file and an empty From, means email is not configured', () => {
    expect(smtpConfigFromEnv({}, readFile)).toBeNull();
    expect(
      smtpConfigFromEnv(
        { LF_SMTP_URL_FILE: '/run/secrets/none', LF_SMTP_FROM: '' },
        readFile,
      ),
    ).toBeNull();
  });

  it('SS-PLAT-410 reads the URL from LF_SMTP_URL_FILE (trimmed) and From from the plain variable', () => {
    expect(
      smtpConfigFromEnv(
        { LF_SMTP_URL_FILE: '/run/secrets/smtp_url', LF_SMTP_FROM: 'Billing <b@harbour.example>' },
        readFile,
      ),
    ).toEqual({ url: URL_WITH_PASSWORD, from: 'Billing <b@harbour.example>' });
  });

  it('SS-PLAT-410 the plain LF_SMTP_URL still works outside compose (development, tests)', () => {
    expect(
      smtpConfigFromEnv({ LF_SMTP_URL: 'smtp://127.0.0.1:2525', LF_SMTP_FROM: 'a@b.example' }),
    ).toEqual({ url: 'smtp://127.0.0.1:2525', from: 'a@b.example' });
  });

  it('SS-PLAT-410 a half configuration is a start-up error naming the missing variable', () => {
    expect(() =>
      smtpConfigFromEnv({ LF_SMTP_URL_FILE: '/run/secrets/smtp_url', LF_SMTP_FROM: '' }, readFile),
    ).toThrow(/LF_SMTP_FROM/);
    expect(() =>
      smtpConfigFromEnv(
        { LF_SMTP_URL_FILE: '/run/secrets/none', LF_SMTP_FROM: 'a@b.example' },
        readFile,
      ),
    ).toThrow(/LF_SMTP_URL/);
  });

  it('SS-PLAT-410 both LF_SMTP_URL and LF_SMTP_URL_FILE, or an unreadable file, is refused without the value', () => {
    const both = thrown(() =>
      smtpConfigFromEnv(
        {
          LF_SMTP_URL: URL_WITH_PASSWORD,
          LF_SMTP_URL_FILE: '/run/secrets/smtp_url',
          LF_SMTP_FROM: 'a@b.example',
        },
        readFile,
      ),
    );
    expect((both as Error).message).toMatch(/LF_SMTP_URL and LF_SMTP_URL_FILE/);
    expect(leaks(both)).not.toContain(PASSWORD);
    const missing = thrown(() =>
      smtpConfigFromEnv(
        { LF_SMTP_URL_FILE: '/run/secrets/absent', LF_SMTP_FROM: 'a@b.example' },
        readFile,
      ),
    );
    expect((missing as Error).message).toMatch(/LF_SMTP_URL_FILE/);
  });

  it('SS-PLAT-410 a malformed or non-SMTP URL is refused at start with an error that never contains the URL or password', () => {
    for (const file of ['/run/secrets/bad_url', '/run/secrets/ftp_url']) {
      const error = thrown(() =>
        smtpConfigFromEnv({ LF_SMTP_URL_FILE: file, LF_SMTP_FROM: 'a@b.example' }, readFile),
      );
      expect((error as Error).message, file).toMatch(/LF_SMTP_URL/);
      expect(leaks(error), file).not.toContain(PASSWORD);
      expect(leaks(error), file).not.toContain('smtp.example.net');
    }
  });

  it('SS-PLAT-410 SmtpSender never puts the URL into a construction error', () => {
    const error = thrown(
      () => new SmtpSender({ url: `smtps://mailer:${PASSWORD}@[x`, from: 'a@b.example' }),
    );
    expect((error as Error).message).toMatch(/LF_SMTP_URL/);
    expect(leaks(error)).not.toContain(PASSWORD);
  });
});
