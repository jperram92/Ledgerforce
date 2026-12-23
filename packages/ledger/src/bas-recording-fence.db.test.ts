/**
 * SS-PLAT-472 (ledger part) — the BAS recording fence (T-0457 security review 1, M1; DL-1667):
 * while a transaction records a lodged BAS (fence held EXCLUSIVE), a post of the same company waits
 * until it commits; posts of another company and replays do not wait, and two posts never wait for
 * each other. Against a real PostgreSQL as lf_app, on separate connections.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeBasRecordingFence } from './bas-recording-fence.ts';
import type { PostingCommand } from './posting-command.ts';
import { post } from './posting-engine.ts';
import { createLedgerFixture, type LedgerFixture } from './testing/journal-fixture.ts';

let f: LedgerFixture;

const command = (company: string, key: string): PostingCommand => ({
  companyId: company,
  idempotencyKey: key,
  entryDate: '2026-10-24',
  sourceType: 'manual_journal',
  sourceId: 'JNL-FENCE',
  lines: [
    { account: { id: f.chart(company).acct['6200'] ?? '' }, debit: '10.0000' },
    { account: { role: 'SUSPENSE' }, credit: '10.0000' },
  ],
});

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000045720');
  for (const company of [f.companyId, f.otherCompanyId]) {
    await f.inTenant((trx) =>
      trx
        .insertInto('app.number_series')
        .values({ company_id: company, code: 'je_manual_journal', prefix: 'MJ-' })
        .execute(),
    );
  }
});

afterAll(async () => {
  await f.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SS-PLAT-472: no posting commits while a lodged BAS is being recorded [T-0457]', () => {
  it('a post of the same company waits for the recorder; another company and a replay do not', async () => {
    const replayKey = randomUUID();
    await f.inTenant((trx) => post(trx, command(f.companyId, replayKey)));
    const events: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let fenced: () => void = () => undefined;
    const closed = new Promise<void>((r) => {
      fenced = r;
    });
    const recorder = f.inTenant(async (trx) => {
      await closeBasRecordingFence(trx, f.companyId);
      fenced();
      await held;
      events.push('recorder commits');
    });
    await closed;
    const same = f
      .inTenant((trx) => post(trx, command(f.companyId, randomUUID())))
      .then(() => events.push('same company posted'));
    const other = await f.inTenant((trx) => post(trx, command(f.otherCompanyId, randomUUID())));
    const replay = await f.inTenant((trx) => post(trx, command(f.companyId, replayKey)));
    expect(other.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    await sleep(500);
    expect(events).toEqual([]);
    release();
    await recorder;
    await same;
    expect(events).toEqual(['recorder commits', 'same company posted']);
  });

  it('two posts of the same company do not wait for each other', async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => f.inTenant((trx) => post(trx, command(f.companyId, randomUUID())))),
    );
    expect(results.every((r) => !r.replayed)).toBe(true);
  });
});
