/**
 * T-0316: the SMTP envelope the sender builds names only the mailbox the header names. These are
 * the proofs of concept of three nodemailer addressparser advisories (GHSA-8c8m-p3m8-cjg8,
 * GHSA-m943-m63m-w62w, GHSA-85x2-q946-cp5h; fixed in 10.1.4), with example domains. Each value is
 * a valid RFC 5322 address that a conformant parser reads as a victim.example mailbox; nodemailer
 * before 10.1.4 issued RCPT TO an evil.example address instead. Real SMTP to the in-process sink.
 *
 * LedgerForce's stored addresses (party_contact.email, bank_detail_change_notice.recipient_email,
 * user invites) must match `^[^@\s]+@[^@\s]+$`, which refuses these two-`@` values, so the
 * advisories were not reachable through stored data (DL-1290); this test pins the fixed parser
 * for any future caller that passes a header-style address to the sender.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SmtpSender } from './sender.js';
import { SmtpSink } from './testing/smtp-sink.js';

const sink = new SmtpSink();
let sender: SmtpSender;

beforeAll(async () => {
  await sink.start();
  sender = new SmtpSender({ url: sink.url, from: 'billing@harbour.example' });
});

afterAll(async () => {
  await sink.stop();
});

/** Each case names one mailbox at victim.example; the envelope must hold one RCPT at that domain. */
const CASES: readonly { advisory: string; to: string; intended: string | null }[] = [
  {
    advisory: 'GHSA-8c8m-p3m8-cjg8 (nested comment)',
    to: 'Victim (x(y) <evil@evil.example>) <v@victim.example>',
    intended: 'v@victim.example',
  },
  {
    advisory: 'GHSA-m943-m63m-w62w (";" in a comment inside a group)',
    to: 'G: (a; <evil@evil.example>) <v@victim.example>;',
    intended: 'v@victim.example',
  },
  {
    advisory: 'GHSA-m943-m63m-w62w (";" in a quoted display name inside a group)',
    to: 'G: "a;" "<evil@evil.example>" <v@victim.example>;',
    intended: 'v@victim.example',
  },
  {
    advisory: 'GHSA-85x2-q946-cp5h (">" in a quoted local part of an angle-addr)',
    to: '<"a@evil.example>"@victim.example>',
    // nodemailer 10.1.7 writes the quoted local part's ">" as a space in the envelope; the
    // advisory is about the domain, so only the domain is pinned here.
    intended: null,
  },
];

describe('SmtpSender recipient parsing (nodemailer addressparser advisories)', () => {
  for (const c of CASES) {
    it(`SS-PLAT-275 ${c.advisory}: RCPT TO goes only to the header's mailbox at victim.example`, async () => {
      const before = sink.messages.length;
      await sender.send({ to: [c.to], subject: 'Invoice INV-1', text: 'Hello' });
      const sent = sink.messages.slice(before);
      expect(sent).toHaveLength(1);
      const to = sent[0]?.to ?? [];
      expect(to).toHaveLength(1);
      expect(to[0]?.slice(to[0].lastIndexOf('@') + 1)).toBe('victim.example');
      if (c.intended !== null) expect(to).toEqual([c.intended]);
    });
  }
});
