import { describe, expect, it } from 'vitest';
import { AdminApiError } from '../admin/client.ts';
import {
  acknowledgeMessageFor,
  acknowledgementLine,
  attentionSentences,
  explainFailure,
  needsSmallTeamException,
  notePreflight,
  noticeLabel,
  notSentAdvice,
  notSentReason,
  retryMessageFor,
  salesforceLink,
} from './logic.ts';

describe('SS-PLAT-161 failed security notices: plain words', () => {
  it('SS-PLAT-161 names the change with the last 3 digits only [T-0209]', () => {
    expect(
      noticeLabel({
        kind: 'remittance_account_changed',
        context: 'Harbour & Co Pty Ltd',
        account_last3: '321',
      }),
    ).toBe('Remittance account of Harbour & Co Pty Ltd changed, new account ending in 321');
    expect(
      noticeLabel({
        kind: 'bank_details_changed',
        context: 'Office Supplies',
        account_last3: null,
      }),
    ).toBe('Bank details of Office Supplies changed');
  });

  it('SS-PLAT-161 explains SMTP failures without SMTP words [T-0209]', () => {
    expect(explainFailure({ last_smtp_code: 550, last_error_code: 'EENVELOPE' })).toMatch(
      /refused the email/,
    );
    expect(explainFailure({ last_smtp_code: 421, last_error_code: null })).toMatch(
      /try again later/,
    );
    expect(explainFailure({ last_smtp_code: 535, last_error_code: 'EAUTH' })).toMatch(/sign in/);
    expect(explainFailure({ last_smtp_code: null, last_error_code: 'ETIMEDOUT' })).toMatch(
      /could not reach/,
    );
    expect(explainFailure({ last_smtp_code: null, last_error_code: null })).toBe(
      'The email could not be sent.',
    );
  });

  it('SS-PLAT-161 a notice that is no longer failing is explained [T-0209]', () => {
    expect(
      retryMessageFor(new AdminApiError(409, { error: 'security_notice_not_failed' })),
    ).toMatch(/no longer failing/);
  });
});

describe('SS-PLAT-243 notices not sent: plain words', () => {
  it('SS-PLAT-243 says why and never suggests sending to a contact added later [T-0219]', () => {
    expect(notSentReason({ kind: 'bank_details_changed' })).toBe(
      'The supplier had no remittance contact with an email address.',
    );
    expect(notSentReason({ kind: 'remittance_account_changed' })).toMatch(
      /Nobody was an active Owner or Finance Admin/,
    );
    const supplier = notSentAdvice({ kind: 'bank_details_changed', context: 'Quiet Traders' });
    expect(supplier).toMatch(/^Phone Quiet Traders on a number you had before the change/);
    expect(supplier).toMatch(/Remittance role in Salesforce so the next change is emailed/);
    expect(notSentAdvice({ kind: 'bank_details_changed', context: '' })).toMatch(
      /^Phone the supplier/,
    );
    expect(notSentAdvice({ kind: 'remittance_account_changed', context: 'Harbour' })).toMatch(
      /Owner or Finance Admin role/,
    );
  });
});

describe('SS-PLAT-250 acknowledging notices not sent: plain words', () => {
  it('SS-PLAT-250 the alert words the failed and the unacknowledged counts in their own sentences [T-0289]', () => {
    expect(attentionSentences(0, 0)).toEqual([]);
    expect(attentionSentences(2, 0)).toEqual([
      '2 security notices could not be emailed. They tell people that a bank account changed. LedgerForce keeps trying; you can see why and send them again now.',
    ]);
    expect(attentionSentences(1, 0)).toEqual([
      '1 security notice could not be emailed. It tells people that a bank account changed. LedgerForce keeps trying; you can see why and send it again now.',
    ]);
    expect(attentionSentences(0, 1)).toEqual([
      '1 security notice was not sent because nobody was on record to receive it. Confirm the change another way and record how.',
    ]);
    expect(attentionSentences(2, 3)).toEqual([
      '2 security notices could not be emailed. They tell people that a bank account changed. LedgerForce keeps trying; you can see why and send them again now.',
      '3 security notices were not sent because nobody was on record to receive them. Confirm each change another way and record how.',
    ]);
    // Anything that is not a positive whole number is ignored, never shown.
    expect(attentionSentences(-1, Number.NaN)).toEqual([]);
  });

  it('SS-PLAT-250 the note is at least 10 and at most 1000 characters after trimming [T-0289]', () => {
    expect(notePreflight('  ok  ')).toBe(
      'Say how you confirmed the change, in at least 10 characters.',
    );
    expect(notePreflight('x'.repeat(1001))).toBe('Keep it to 1000 characters.');
    expect(notePreflight('  Phoned them on the number on file.  ')).toBeNull();
  });

  it('SS-PLAT-250 refusals are explained; the record says who, when and how [T-0289]', () => {
    expect(
      acknowledgeMessageFor(
        new AdminApiError(403, { error: 'security_notice_acknowledger_requested_change' }),
      ),
    ).toBe('You asked for this change, so someone else must confirm it and record how.');
    expect(
      acknowledgeMessageFor(
        new AdminApiError(409, { error: 'security_notice_already_acknowledged' }),
      ),
    ).toMatch(/already recorded how this change was confirmed/);
    expect(
      acknowledgeMessageFor(new AdminApiError(409, { error: 'security_notice_not_no_recipient' })),
    ).toMatch(/had someone to send it to/);
    expect(acknowledgeMessageFor(new AdminApiError(400, { error: 'invalid_note' }))).toMatch(
      /at least 10 characters/,
    );
    expect(
      acknowledgementLine({
        by: 'Sam Nguyen',
        at: '2026-11-26T01:00:00.000Z',
        note: 'Phoned them.',
      }),
    ).toMatch(/^Confirmed by Sam Nguyen on 26 Nov 2026/);
  });
});

describe('SS-PLAT-254/255 security review fixes: plain words', () => {
  it('SS-PLAT-255 a note with an account or phone number is caught before it is sent [T-0289]', () => {
    const msg =
      'Leave out account and phone numbers: say how you checked, for example "phoned the number on file".';
    expect(notePreflight('Called Jo, confirmed account 12345678 is theirs.')).toBe(msg);
    expect(notePreflight('Phoned 0412 345 678 and they confirmed it.')).toBe(msg);
    expect(notePreflight('Phoned on 30/11/2026 at 2:15 pm; ext 204 confirmed.')).toBeNull();
    expect(acknowledgeMessageFor(new AdminApiError(400, { error: 'note_contains_number' }))).toBe(
      msg,
    );
  });

  it('SS-PLAT-254 the SoD refusal names the rule and says when a small-team exception is needed [T-0289]', () => {
    expect(
      acknowledgeMessageFor(
        new AdminApiError(403, {
          error: 'sod_violation',
          rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
          small_team_exception_required: false,
        }),
      ),
    ).toBe('You asked for this change, so someone else must confirm it and record how.');
    expect(
      acknowledgeMessageFor(
        new AdminApiError(403, {
          error: 'sod_violation',
          rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
          small_team_exception_required: true,
        }),
      ),
    ).toBe(
      'You asked for this change and nobody else can confirm it. Small-team mode lets you go ahead as a recorded exception: say why below. It will be on the weekly review of control exceptions.',
    );
    expect(
      needsSmallTeamException(
        new AdminApiError(403, {
          error: 'sod_violation',
          rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
          small_team_exception_required: true,
        }),
      ),
    ).toBe(true);
    expect(needsSmallTeamException(new AdminApiError(409, { error: 'x' }))).toBe(false);
  });
});

describe('SS-PLAT-262 the Salesforce link only to a Salesforce host (T-0300 m-4)', () => {
  it('SS-PLAT-262 an https *.salesforce.com or *.force.com URL is a link; anything else is words [T-0300]', () => {
    expect(salesforceLink('https://harbour.my.salesforce.com/001G000001SUbc4IAD')).toEqual({
      href: 'https://harbour.my.salesforce.com/001G000001SUbc4IAD',
    });
    expect(salesforceLink(null)).toEqual({
      text: 'This supplier is not linked to a Salesforce account.',
    });
    for (const u of [
      'https://harbour.my.salesforce.com.evil.example/001G000001SUbc4IAD',
      'http://harbour.my.salesforce.com/001G000001SUbc4IAD',
      'javascript:alert(1)//.salesforce.com',
      'https://harbour.my.salesforce.com:8443/001G000001SUbc4IAD',
    ]) {
      expect(salesforceLink(u), u).toEqual({
        text: 'The Salesforce address on file is not a Salesforce domain, so there is no link. Open the supplier in Salesforce yourself.',
      });
    }
  });
});

describe('SS-PLAT-264 the note filter catches separators and other digits, and lets dates through (T-0304 LOW-2)', () => {
  it('SS-PLAT-264 dots, slashes, double spaces, fullwidth and Arabic-Indic digits are caught; ISO dates pass [T-0304]', () => {
    const msg =
      'Leave out account and phone numbers: say how you checked, for example "phoned the number on file".';
    for (const note of [
      'Account 123.456.78 confirmed.',
      'Account 12/34/56/78 confirmed.',
      'Account 12  34  56  78 confirmed.',
      'Account １２３４５６７８ confirmed.',
      'Account ٠١٢٣٤٥٦٧ confirmed.',
    ])
      expect(notePreflight(note), note).toBe(msg);
    expect(notePreflight('Phoned on 2026-11-30 and the supplier confirmed it.')).toBeNull();
    expect(notePreflight('Phoned on 30/11/2026 at 2:15 pm; ext 204 confirmed.')).toBeNull();
  });
});
