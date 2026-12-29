/**
 * The Salesforce connection's key pair and self-signed certificate, made by LedgerForce
 * (T-0518, ADR-0151 decision 1, RQ-0271 F7). Node has no API to write an X.509 certificate, so
 * this writes one fixed structure in DER (RFC 5280 §4.1): TBSCertificate v3, a random positive
 * 16-byte serial, sha256WithRSAEncryption, CN issuer = subject, validity, SPKI, and the BIT
 * STRING signature. Promoted from the test helper of DL-0108; tests check every certificate it
 * writes against X509Certificate and openssl. No dependency.
 *
 * The private key is returned to the caller only to be sealed at once; it is never sent anywhere.
 */
import {
  createSign,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';

/** Design §5.2: rotate every 12 months. */
export const CERTIFICATE_VALIDITY_MONTHS = 12;
const RSA_BITS = 2048;

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out: number[] = [40 * (parts[0] ?? 0) + (parts[1] ?? 0)];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p % 128];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128))
      chunk.unshift(0x80 | (v % 128));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

/** UTCTime before 2050, GeneralizedTime from 2050 (RFC 5280 §4.1.2.5). */
function time(d: Date): Buffer {
  const compact = d.toISOString().slice(0, 19).replace(/[-:T]/g, '') + 'Z';
  const year = d.getUTCFullYear();
  return year >= 1950 && year < 2050
    ? tlv(0x17, Buffer.from(compact.slice(2), 'ascii'))
    : tlv(0x18, Buffer.from(compact, 'ascii'));
}

const name = (cn: string): Buffer =>
  seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));

const SHA256_RSA = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));

// Control characters are refused in a common name (it is printed in Salesforce and openssl).
// eslint-disable-next-line no-control-regex -- DL-1828: the check is for control characters.
const CONTROL = /[\u0000-\u001f\u007f]/;

function checkCommonName(cn: string): string {
  const t = cn.trim();
  if (t.length === 0 || t.length > 64 || CONTROL.test(t)) {
    throw new RangeError('certificate common name must be 1 to 64 printable characters');
  }
  return t;
}

export interface CertificateOptions {
  commonName: string;
  notBefore: Date;
  notAfter: Date;
  /** Serial bytes; random by default (16 bytes). */
  serial?: Buffer;
}

/** A self-signed certificate PEM for the key pair (second precision). */
export function writeSelfSignedCertificate(
  keys: { privateKey: KeyObject; publicKey: KeyObject },
  o: CertificateOptions,
): string {
  const cn = checkCommonName(o.commonName);
  const serial = Buffer.from(o.serial ?? randomBytes(16));
  // DER INTEGER: positive (top bit clear) and minimal (first byte 1..7f).
  serial[0] = (serial[0] ?? 0) & 0x7f || 0x01;
  const spki = keys.publicKey.export({ type: 'spki', format: 'der' });
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // [0] EXPLICIT version v3
    tlv(0x02, serial),
    SHA256_RSA,
    name(cn),
    seq(time(o.notBefore), time(o.notAfter)),
    name(cn),
    spki,
  );
  const signature = createSign('RSA-SHA256').update(tbs).sign(keys.privateKey);
  const der = seq(tbs, SHA256_RSA, tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  const b64 = der
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd();
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

export interface ConnectionKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** PKCS#8 PEM: seal it at once; never return or log it. */
  privateKeyPem: string;
  certificatePem: string;
  sha256Fingerprint: string;
  notBefore: Date;
  notAfter: Date;
}

/** A new RSA 2048 key pair and its certificate, valid 12 months from `now` (whole seconds). */
export function generateConnectionKeyPair(o: {
  commonName: string;
  now?: Date;
}): ConnectionKeyPair {
  const cn = checkCommonName(o.commonName);
  const notBefore = new Date(Math.floor((o.now ?? new Date()).getTime() / 1000) * 1000);
  const notAfter = new Date(notBefore);
  notAfter.setUTCMonth(notAfter.getUTCMonth() + CERTIFICATE_VALIDITY_MONTHS);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: RSA_BITS });
  const certificatePem = writeSelfSignedCertificate(
    { privateKey, publicKey },
    { commonName: cn, notBefore, notAfter },
  );
  return {
    privateKey,
    publicKey,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certificatePem,
    // Same form as inspectCredentials (lower-case hex, no colons), as stored in cert_sha256.
    sha256Fingerprint: new X509Certificate(certificatePem).fingerprint256
      .replace(/:/g, '')
      .toLowerCase(),
    notBefore,
    notAfter,
  };
}
