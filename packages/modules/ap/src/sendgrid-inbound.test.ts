/**
 * SendGrid Inbound Parse primitives (T-0223, ADR-0126, RQ-0208): the ECDSA P-256 verifier against
 * SendGrid's own recorded vector, key parsing, the replay key and envelope parsing. Pure; no
 * database.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InboundWebhookError } from './inbound-webhook.ts';
import {
  envelopeRecipients,
  sendgridPublicKey,
  sendgridReplayKey,
  verifySendgridSignature,
} from './sendgrid-inbound.ts';
import { SENDGRID_VECTOR, sendgridKeyPair, sendgridSign } from './testing/sendgrid-parse.ts';

const V = SENDGRID_VECTOR;
const NOW = 1600112502; // V.timestamp, in seconds
const KEY = sendgridPublicKey(V.publicKey);

const reason = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof InboundWebhookError) return e.reason;
    throw e;
  }
  return 'accepted';
};

const verify = (
  h: { timestamp?: string; signature?: string },
  body: Buffer = V.payload,
  keys = [KEY],
  now = NOW,
) => reason(() => verifySendgridSignature(h, body, keys, now));

/** (r, s) → (r, n − s): the same signature in its other valid form (ECDSA malleability). */
function malleate(b64: string): string {
  const der = Buffer.from(b64, 'base64');
  const n = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  const rLen = der[3] ?? 0;
  const r = der.subarray(4, 4 + rLen);
  const sLen = der[5 + rLen] ?? 0;
  const s = BigInt(`0x${der.subarray(6 + rLen, 6 + rLen + sLen).toString('hex')}`);
  let hex = (n - s).toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let s2 = Buffer.from(hex, 'hex');
  if ((s2[0] ?? 0) & 0x80) s2 = Buffer.concat([Buffer.from([0]), s2]);
  const body = Buffer.concat([
    Buffer.from([0x02, r.length]),
    r,
    Buffer.from([0x02, s2.length]),
    s2,
  ]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]).toString('base64');
}

describe('SS-PLAT-239 SendGrid signature: ECDSA P-256/SHA-256 over timestamp ‖ raw body, ±300 s', () => {
  it("SS-PLAT-239 accepts SendGrid's recorded vector, and any configured key during a roll", () => {
    expect(verify({ timestamp: V.timestamp, signature: V.signature })).toBe('accepted');
    const other = sendgridPublicKey(sendgridKeyPair().publicKey);
    expect(
      verify(
        { timestamp: V.timestamp, signature: V.signature },
        V.payload,
        [other, KEY],
        NOW + 300,
      ),
    ).toBe('accepted');
  });

  it('SS-PLAT-239 refuses a changed body, timestamp or signature, or another key', () => {
    const h = { timestamp: V.timestamp, signature: V.signature };
    expect(verify(h, Buffer.from(V.payload.toString().replace('dropped', 'delivered')))).toBe(
      'bad_signature',
    );
    // The trailing CRLF is part of the signed body.
    expect(verify(h, V.payload.subarray(0, V.payload.length - 2))).toBe('bad_signature');
    expect(verify({ ...h, timestamp: String(NOW + 1) }, V.payload, [KEY], NOW + 1)).toBe(
      'bad_signature',
    );
    const flipped = Buffer.from(V.signature, 'base64');
    flipped[10] = (flipped[10] ?? 0) ^ 1;
    expect(verify({ ...h, signature: flipped.toString('base64') })).toBe('bad_signature');
    const other = sendgridPublicKey(sendgridKeyPair().publicKey);
    expect(verify(h, V.payload, [other])).toBe('bad_signature');
  });

  it('SS-PLAT-239 missing headers are missing_signature; malformed ones bad_signature or malformed', () => {
    expect(verify({ timestamp: V.timestamp })).toBe('missing_signature');
    expect(verify({ signature: V.signature })).toBe('missing_signature');
    expect(verify({ timestamp: '', signature: V.signature })).toBe('missing_signature');
    expect(verify({ timestamp: 'abc', signature: V.signature })).toBe('bad_signature');
    expect(verify({ timestamp: `${V.timestamp}, ${V.timestamp}`, signature: V.signature })).toBe(
      'bad_signature',
    );
    expect(verify({ timestamp: V.timestamp, signature: 'not base64!' })).toBe('bad_signature');
    // Two headers joined by Node (", ") are refused, never half-read.
    expect(verify({ timestamp: V.timestamp, signature: `${V.signature}, ${V.signature}` })).toBe(
      'bad_signature',
    );
    expect(verify({ timestamp: V.timestamp, signature: 'A'.repeat(200) })).toBe('bad_signature');
  });

  it('SS-PLAT-239 a valid signature outside ±300 s is stale, checked after the signature', () => {
    const h = { timestamp: V.timestamp, signature: V.signature };
    expect(verify(h, V.payload, [KEY], NOW + 301)).toBe('stale_timestamp');
    expect(verify(h, V.payload, [KEY], NOW - 301)).toBe('stale_timestamp');
    expect(verify(h, V.payload, [KEY], NOW - 300)).toBe('accepted');
    // A forgery is a bad signature whatever its age (no oracle on the window).
    expect(
      verify(
        {
          ...h,
          signature: malleate(sendgridSign(sendgridKeyPair().privateKey, V.timestamp, V.payload)),
        },
        V.payload,
        [KEY],
        NOW + 9999,
      ),
    ).toBe('bad_signature');
  });

  it('SS-PLAT-239 no key configured is not_configured', () => {
    expect(verify({ timestamp: V.timestamp, signature: V.signature }, V.payload, [])).toBe(
      'not_configured',
    );
  });

  it('SS-PLAT-239 the replay key is SHA-256(timestamp ‖ body): the malleated twin of a signature verifies but has the same key', () => {
    const twin = malleate(V.signature);
    expect(twin).not.toBe(V.signature);
    expect(verify({ timestamp: V.timestamp, signature: twin })).toBe('accepted');
    const key = sendgridReplayKey(V.timestamp, V.payload);
    // sha256("1600112502" ‖ payload), computed independently of the signature bytes.
    expect(key.toString('hex')).toBe(
      'd42fd42f9a2ff2ac684950bcd351d3cd6e0f60d4e944637cf97c2226bc224548',
    );
    expect(sendgridReplayKey(String(NOW + 1), V.payload).equals(key)).toBe(false);
    // The key is over the exact signed bytes: moving a digit between timestamp and body gives the
    // same signed message, hence the same key — such a variant is a duplicate, never a new item
    // (and a real body starts with "--", so it would not parse anyway).
    expect(
      sendgridReplayKey('1', Buffer.from('2x')).equals(sendgridReplayKey('12', Buffer.from('x'))),
    ).toBe(true);
  });
});

describe('SS-PLAT-239 SendGrid public keys: P-256 only, base64 SPKI DER or PEM', () => {
  it('SS-PLAT-239 parses the base64 DER SendGrid shows and the same key as PEM', () => {
    const pem = `-----BEGIN PUBLIC KEY-----\n${V.publicKey}\n-----END PUBLIC KEY-----\n`;
    const k = sendgridPublicKey(pem);
    expect(verify({ timestamp: V.timestamp, signature: V.signature }, V.payload, [k])).toBe(
      'accepted',
    );
  });

  it('SS-PLAT-239 refuses other curves, RSA keys, private keys and garbage', () => {
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64');
    expect(() => sendgridPublicKey(p384)).toThrow(/P-256/);
    expect(() => sendgridPublicKey(rsa)).toThrow(/P-256/);
    expect(() => sendgridPublicKey('not a key')).toThrow(/public key/);
    expect(() => sendgridPublicKey('')).toThrow(/public key/);
  });
});

describe('SS-PLAT-240 SendGrid envelope: JSON object with a `to` array of strings', () => {
  it('SS-PLAT-240 returns the envelope recipients in order', () => {
    expect(envelopeRecipients('{"to":["a@x.example","B@Y.example"],"from":"s@z.example"}')).toEqual(
      ['a@x.example', 'B@Y.example'],
    );
  });

  it('SS-PLAT-240 anything else is malformed_form (at most 50 recipients)', () => {
    for (const bad of [
      '',
      'not json',
      '[]',
      'null',
      '{"from":"s@z.example"}',
      '{"to":"a@x.example"}',
      '{"to":[1]}',
      '{"to":[]}',
      JSON.stringify({ to: Array.from({ length: 51 }, (_, i) => `a${String(i)}@x.example`) }),
    ]) {
      expect(reason(() => envelopeRecipients(bad))).toBe('malformed_form');
    }
    expect(
      envelopeRecipients(
        JSON.stringify({ to: Array.from({ length: 50 }, (_, i) => `a${String(i)}@x.example`) }),
      ),
    ).toHaveLength(50);
  });
});
