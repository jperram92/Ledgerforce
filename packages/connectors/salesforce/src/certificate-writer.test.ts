/**
 * SS-PLAT-578 (T-0518, ADR-0151 decision 1, RQ-0271 F7): LedgerForce makes the key pair and a
 * self-signed X.509 v3 certificate itself, with no dependency. Every certificate the writer makes is
 * checked against node:crypto's X509Certificate and, where openssl is installed, against
 * `openssl x509 -text` and `openssl verify`.
 */
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CERTIFICATE_VALIDITY_MONTHS,
  generateConnectionKeyPair,
  writeSelfSignedCertificate,
} from './certificate-writer.ts';
import { inspectCredentials } from './certificate.ts';

const dir = mkdtempSync(join(tmpdir(), 'lf-cert-writer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

describe('SS-PLAT-578 the certificate LedgerForce writes [T-0518]', () => {
  const now = new Date('2026-12-27T03:04:05.678Z');
  const made = generateConnectionKeyPair({ commonName: 'LedgerForce Harbour & Co Pty Ltd', now });

  it('is a v3 self-signed RSA 2048 sha256 certificate, valid 12 months from now (seconds), that node:crypto parses and verifies', () => {
    expect(CERTIFICATE_VALIDITY_MONTHS).toBe(12);
    const x = new X509Certificate(made.certificatePem);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(x.subject).toBe('CN=LedgerForce Harbour & Co Pty Ltd');
    expect(x.issuer).toBe(x.subject);
    expect(x.publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
    expect(new Date(x.validFrom).toISOString()).toBe('2026-12-27T03:04:05.000Z');
    expect(new Date(x.validTo).toISOString()).toBe('2027-12-27T03:04:05.000Z');
    expect(made.notBefore.toISOString()).toBe('2026-12-27T03:04:05.000Z');
    expect(made.notAfter.toISOString()).toBe('2027-12-27T03:04:05.000Z');
    expect(made.sha256Fingerprint).toBe(x.fingerprint256.replace(/:/g, '').toLowerCase());
  });

  it('pairs with its private key: the existing credential check accepts them', () => {
    const info = inspectCredentials(made.privateKeyPem, made.certificatePem, now);
    expect(info.sha256Fingerprint).toBe(made.sha256Fingerprint);
    expect(info.notAfter.toISOString()).toBe(made.notAfter.toISOString());
  });

  it('serials are positive, 16 bytes, and differ between certificates', () => {
    const other = generateConnectionKeyPair({
      commonName: 'LedgerForce Harbour & Co Pty Ltd',
      now,
    });
    const s1 = new X509Certificate(made.certificatePem).serialNumber;
    const s2 = new X509Certificate(other.certificatePem).serialNumber;
    expect(s1).not.toBe(s2);
    expect(s1).toMatch(/^[0-7][0-9A-F]{31}$/);
  });

  it('dates from 2050 are written as GeneralizedTime and still parse', () => {
    const keys = generateConnectionKeyPair({ commonName: 'Late', now });
    const pem = writeSelfSignedCertificate(
      { privateKey: keys.privateKey, publicKey: keys.publicKey },
      {
        commonName: 'Late',
        notBefore: new Date('2049-06-01T00:00:00Z'),
        notAfter: new Date('2050-06-01T00:00:00Z'),
      },
    );
    expect(new Date(new X509Certificate(pem).validTo).toISOString()).toBe(
      '2050-06-01T00:00:00.000Z',
    );
  });

  it('refuses a common name that is empty, over 64 characters or holds control characters', () => {
    for (const cn of ['', ' ', 'x'.repeat(65), 'a\nb'])
      expect(() => generateConnectionKeyPair({ commonName: cn, now }), JSON.stringify(cn)).toThrow(
        /common name/,
      );
  });

  it.runIf(hasOpenssl)(
    'openssl reads it as X.509 v3, sha256WithRSAEncryption, and verifies it',
    () => {
      const file = join(dir, 'c.pem');
      writeFileSync(file, made.certificatePem);
      const text = execFileSync('openssl', ['x509', '-in', file, '-noout', '-text'], {
        encoding: 'utf8',
      });
      expect(text).toContain('Version: 3 (0x2)');
      expect(text).toContain('Signature Algorithm: sha256WithRSAEncryption');
      expect(text).toContain('Public-Key: (2048 bit)');
      expect(
        execFileSync('openssl', ['verify', '-CAfile', file, file], { encoding: 'utf8' }).trim(),
      ).toBe(`${file}: OK`);
    },
  );
});
