/**
 * SS-PLAT-411 (T-0390, RQ-0249 F2, DL-1572): rendering leaves the outbox consumer. The render request
 * topic is delivered through its own queue, `outbox.render`, grouped by tenant so a consumer with
 * localGroupConcurrency 1 runs at most one render per tenant in its process (DL-1582, security
 * review M-1); every other topic stays on outbox.deliver.
 * The render queue has the outbox's retry policy and dead-letter queue, so Sync issues are unchanged.
 */
import { describe, expect, it } from 'vitest';
import {
  deliveryRoute,
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_QUEUE_OPTIONS,
  OUTBOX_RENDER_QUEUE,
  OUTBOX_RENDER_QUEUE_OPTIONS,
  OUTBOX_RENDER_WORK,
} from './queue.ts';

const TENANT = '01900000-0000-7000-8000-000000039001';

describe('SS-PLAT-411 outbox delivery routing [T-0390]', () => {
  it('SS-PLAT-411 the render request goes to outbox.render, grouped by tenant', () => {
    expect(OUTBOX_RENDER_QUEUE).toBe('outbox.render');
    expect(deliveryRoute('documents.invoice_pdf.requested', TENANT)).toEqual({
      queue: OUTBOX_RENDER_QUEUE,
      group: { id: TENANT },
    });
  });

  it('SS-PLAT-411 every other topic stays on outbox.deliver, ungrouped', () => {
    for (const topic of [
      'ar.invoice.posted',
      'documents.invoice_pdf.stored',
      'ledger.entry.posted',
    ]) {
      expect(deliveryRoute(topic, TENANT)).toEqual({ queue: OUTBOX_QUEUE });
    }
  });

  it('SS-PLAT-411 the render queue keeps the outbox retry policy and dead-letter queue', () => {
    expect(OUTBOX_RENDER_QUEUE_OPTIONS).toEqual(OUTBOX_QUEUE_OPTIONS);
    expect(OUTBOX_RENDER_QUEUE_OPTIONS.deadLetter).toBe(OUTBOX_DEAD_LETTER_QUEUE);
  });

  it('SS-PLAT-411 the render consumer runs two renders at once, at most one per tenant', () => {
    expect(OUTBOX_RENDER_WORK).toEqual({ localConcurrency: 2, localGroupConcurrency: 1 });
  });
});
