/**
 * T-0463 (RQ-0255, DL-1653): the redacted line names class and code only, each through a strict
 * pattern; the route is Express's pattern, never the URL; nothing of the message survives.
 */
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { errorFacts, unexpectedErrorLine } from './redacting-exception.filter.ts';

const RAW = 'company 0190aaaa-0000-7000-8000-00000000beef amount 123.45';

describe('T-0463 errorFacts', () => {
  it('reads the class from name or constructor and the code from errorCode, stripeCode, code', () => {
    class GuardError extends Error {}
    expect(errorFacts(new GuardError(RAW))).toEqual({ errorClass: 'GuardError', errorCode: null });
    expect(errorFacts(Object.assign(new Error(RAW), { name: 'error', code: '42P01' }))).toEqual({
      errorClass: 'error',
      errorCode: '42P01',
    });
    expect(
      errorFacts(Object.assign(new Error(RAW), { errorCode: 'PERIOD_CLOSED', code: 'x' })),
    ).toEqual({ errorClass: 'Error', errorCode: 'PERIOD_CLOSED' });
    expect(
      errorFacts(
        Object.assign(new Error(RAW), { name: 'StripeApiError', stripeCode: 'api_error' }),
      ),
    ).toEqual({ errorClass: 'StripeApiError', errorCode: 'api_error' });
  });

  it('drops a class or code that does not match its pattern, and handles non-errors', () => {
    expect(errorFacts(Object.assign(new Error(RAW), { name: RAW, code: RAW }))).toEqual({
      errorClass: 'Error',
      errorCode: null,
    });
    expect(errorFacts(RAW)).toEqual({ errorClass: 'string', errorCode: null });
    expect(errorFacts(null)).toEqual({ errorClass: 'object', errorCode: null });
    expect(errorFacts({ message: RAW })).toEqual({ errorClass: 'Error', errorCode: null });
  });
});

describe('T-0463 unexpectedErrorLine', () => {
  it('uses the route pattern, not the URL, and no message text', () => {
    const req = {
      method: 'GET',
      originalUrl: `/ar/invoices/0190aaaa-0000-7000-8000-00000000beef?amount=123.45`,
      route: { path: '/ar/invoices/:id' },
    } as unknown as Request;
    const line = unexpectedErrorLine(new TypeError(RAW), req);
    // T-0478: then where it was raised (this file), as path:line only.
    expect(line).toMatch(
      /^unexpected error TypeError on GET \/ar\/invoices\/:id \(request -\) at apps\/api\/src\/security\/redacting-exception\.filter\.test\.ts:\d+(, [^ ]+:\d+)?$/,
    );
    expect(line).not.toContain('beef');
  });

  it('without a request or route it still logs class and code only', () => {
    expect(unexpectedErrorLine(new RangeError(RAW), undefined)).toMatch(
      /^unexpected error RangeError on - - \(request -\) at apps\/api\/src\/security\/redacting-exception\.filter\.test\.ts:\d+(, [^ ]+:\d+)?$/,
    );
    // An error without application frames (or no stack) logs no location.
    const bare = new RangeError(RAW);
    bare.stack = String(bare);
    expect(unexpectedErrorLine(bare, undefined)).toBe(
      'unexpected error RangeError on - - (request -)',
    );
  });

  it('T-0478 a database error on our schemas adds the constraint name', () => {
    const e = Object.assign(new Error(RAW), {
      name: 'error',
      code: '23505',
      schema: 'app',
      constraint: 'invoice_number_uq',
    });
    e.stack = String(e);
    expect(unexpectedErrorLine(e, undefined)).toBe(
      'unexpected error error 23505 constraint invoice_number_uq on - - (request -)',
    );
  });
});
