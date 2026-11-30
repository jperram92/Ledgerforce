/**
 * SS-PLAT-209 — the plain words of the Bills mailbox screen (T-0237, ADR-0111, DL-0996): status
 * and test result classes, the OAuth callback outcome, which mailbox needs Reconnect, and which
 * authorization URLs the browser may follow.
 */
import { describe, expect, it } from 'vitest';
import type { BillsMailbox } from './client.ts';
import {
  callbackNotice,
  isProviderAuthorizationUrl,
  mailboxRefusalText,
  mailboxTitle,
  needsReconnect,
  providerName,
  statusText,
  testResultText,
} from './mailbox-logic.ts';

const box = (over: Partial<BillsMailbox> = {}): BillsMailbox => ({
  id: 'm1',
  auth_method: 'password',
  provider: null,
  host: 'imap.harbour.example',
  port: 993,
  username: 'bills@harbour.example',
  folder: 'INBOX',
  status: 'active',
  last_polled_at: null,
  last_error: null,
  created_at: '2026-11-23T00:00:00.000Z',
  ...over,
});

describe('SS-PLAT-219 a refused host as a poll status (T-0251)', () => {
  it('SS-PLAT-219 host_not_allowed after a check says what is allowed and what to do, never the class or an address', () => {
    const t = statusText(
      box({
        host: '10.0.0.6',
        last_error: 'host_not_allowed',
        last_polled_at: '2026-11-23T01:00:00.000Z',
      }),
    );
    expect(t).toMatch(/^Not working since the check on /);
    expect(t).toMatch(/public/);
    expect(t).toMatch(/993/);
    expect(t).toMatch(/localhost|private/);
    expect(t).not.toContain('host_not_allowed');
    expect(t).not.toContain('10.0.0.6');
    // A name that resolves into a private network is reported as connect_failed (r13 F4), so
    // the refusal text no longer speaks of where a name points.
    expect(t).not.toMatch(/name points/);
    expect(testResultText('host_not_allowed')).toMatch(/private|internal/);
  });
});

describe('SS-PLAT-209 mailbox words', () => {
  it('SS-PLAT-209 names the mailbox by how it signs in', () => {
    expect(mailboxTitle(box())).toBe('bills@harbour.example on imap.harbour.example');
    expect(
      mailboxTitle(
        box({ auth_method: 'oauth2', provider: 'microsoft', host: 'outlook.office365.com' }),
      ),
    ).toBe('bills@harbour.example, signed in with Microsoft 365');
    expect(providerName('google')).toBe('Google');
  });

  it('SS-PLAT-209 says every status class in plain words, never the class code', () => {
    for (const c of [
      'connect_failed',
      'tls_failed',
      'auth_failed',
      'folder_missing',
      'protocol_error',
      'timeout',
      'too_large',
      'credentials_unreadable',
      'token_rotation_failed',
    ]) {
      const t = statusText(box({ last_error: c, last_polled_at: '2026-11-23T01:00:00.000Z' }));
      expect(t, c).not.toContain(c);
      expect(t.length).toBeGreaterThan(20);
    }
    expect(statusText(box())).toBe(
      'Not checked yet. LedgerForce checks the mailbox every few minutes.',
    );
    expect(statusText(box({ last_polled_at: '2026-11-23T01:00:00.000Z' }))).toMatch(/^Working/);
    expect(
      statusText(
        box({
          auth_method: 'oauth2',
          provider: 'microsoft',
          last_error: 'auth_failed',
          last_polled_at: '2026-11-23T01:00:00.000Z',
        }),
      ),
    ).toMatch(/Reconnect/);
  });

  it('SS-PLAT-209 test results in plain words', () => {
    expect(testResultText('ok')).toMatch(/^Connected/);
    expect(testResultText('host_not_allowed')).toMatch(/private|internal/);
    expect(testResultText('auth_failed')).toMatch(/password|sign-in/);
    expect(testResultText('something_new')).toMatch(/did not work/);
  });

  it('SS-PLAT-209 Reconnect only for an OAuth mailbox whose grant was refused', () => {
    expect(
      needsReconnect(box({ auth_method: 'oauth2', provider: 'google', last_error: 'auth_failed' })),
    ).toBe(true);
    expect(
      needsReconnect(box({ auth_method: 'oauth2', provider: 'google', last_error: 'timeout' })),
    ).toBe(false);
    expect(needsReconnect(box({ last_error: 'auth_failed' }))).toBe(false);
  });

  it('SS-PLAT-209 the callback outcome is announced in words; unknown codes are generic', () => {
    expect(callbackNotice({ mailbox: 'connected' })).toEqual({
      ok: true,
      text: 'Mailbox connected. LedgerForce will start reading bills from it within a few minutes.',
    });
    expect(callbackNotice({ mailbox_error: 'access_denied' })?.text).toMatch(/declined/);
    expect(callbackNotice({ mailbox_error: 'not_configured' })?.ok).toBe(false);
    expect(callbackNotice({ mailbox_error: '<script>' })?.text).not.toContain('<script>');
    expect(callbackNotice({})).toBeNull();
  });

  it('SS-PLAT-209 follows only https authorization URLs of the two providers', () => {
    expect(
      isProviderAuthorizationUrl(
        'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?x=1',
      ),
    ).toBe(true);
    expect(isProviderAuthorizationUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1')).toBe(
      true,
    );
    for (const u of [
      'http://login.microsoftonline.com/x',
      'https://login.microsoftonline.com.evil.example/x',
      'https://evil.example/https://accounts.google.com/',
      'javascript:alert(1)',
      '/settings',
      'not a url',
    ]) {
      expect(isProviderAuthorizationUrl(u), u).toBe(false);
    }
  });
});

describe('SS-PLAT-209 refusals', () => {
  it('SS-PLAT-209 says the API validation message and the not-configured cases', () => {
    expect(mailboxRefusalText('invalid_request', 'host must not be localhost')).toBe(
      'LedgerForce did not accept this: host must not be localhost.',
    );
    expect(mailboxRefusalText('invalid_request', 'x'.repeat(301))).toBeNull();
    expect(mailboxRefusalText('NO_MAILBOX', undefined)).toMatch(/no mailbox/);
    expect(mailboxRefusalText('oauth_not_configured', undefined)).toMatch(/not set up/);
    expect(mailboxRefusalText('forbidden', undefined)).toBeNull();
  });
});
