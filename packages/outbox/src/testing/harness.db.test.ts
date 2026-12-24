/**
 * T-0502 (DL-1758): the harness's tracked clock moves. A move left running by a test that timed
 * out must not make the next test's move fail ("tick() called while a tick is in progress"):
 * `idle()` waits for it. `jump` passes hours at once, while a runtime worker polls, without firing
 * each 2 s poll on the way.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOutboxHarness, type OutboxHarness } from './harness.ts';

let f: LedgerFixture;
let h: OutboxHarness;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000050201');
  h = await createOutboxHarness(f.tdb);
}, 120_000);

afterAll(async () => {
  await h?.close();
  await f?.close();
});

describe('T-0502 tracked clock moves in the outbox harness', () => {
  it('a move still running is waited for by idle(); a raw move meanwhile fails, a move after idle() works', async () => {
    await h.startRuntime();
    const start = h.clock.now();
    // A test that timed out leaves this running (a poll every 2 s fires on the way).
    let finished = false;
    const left = h.tick(60_000).then(() => {
      finished = true;
    });
    await expect(h.clock.tick(1)).rejects.toThrow(/in progress/);
    await h.idle();
    expect(finished).toBe(true);
    await left;
    await h.tick(1);
    expect(h.clock.now()).toBe(start + 60_001);
  }, 60_000);

  it('jump passes 24 h at once and idle() waits for it too', async () => {
    const start = h.clock.now();
    let finished = false;
    const j = h.jump(24 * 3600 * 1000).then(() => {
      finished = true;
    });
    await h.idle();
    expect(finished).toBe(true);
    await j;
    expect(h.clock.now()).toBe(start + 24 * 3600 * 1000);
    await h.tick(2_000);
    expect(h.clock.now()).toBe(start + 24 * 3600 * 1000 + 2_000);
  }, 60_000);
});
