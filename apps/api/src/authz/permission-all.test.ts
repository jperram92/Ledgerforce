/**
 * SS-PLAT-589 (unit part, T-0537, DL-1856, RQ-0274 F4): a route may need several permissions that
 * must ALL hold. A route with one permission keeps exactly its earlier declaration.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STEP_UP_MAX_AGE_SECONDS } from './mfa.ts';
import { RequirePermission, routeAccess, stepUpOf } from './permission.decorator.ts';

describe('SS-PLAT-589 RequirePermission with several permissions [T-0537]', () => {
  it('declares the first permission and the others that must also hold', () => {
    class C {
      @RequirePermission('bank.reconcile', 'ar.receipt.record')
      both() {}
      @RequirePermission('ar.read')
      one() {}
    }
    expect(routeAccess(C.prototype.both, C)).toEqual({
      kind: 'permission',
      permission: 'bank.reconcile',
      also: ['ar.receipt.record'],
    });
    // Unchanged for one permission: no `also` key at all.
    expect(routeAccess(C.prototype.one, C)).toEqual({ kind: 'permission', permission: 'ar.read' });
  });

  it('a class-level declaration with several permissions is inherited as a whole', () => {
    @RequirePermission('ar.read', 'bank.read')
    class C {
      h() {}
    }
    expect(routeAccess(C.prototype.h, C)).toEqual({
      kind: 'permission',
      permission: 'ar.read',
      also: ['bank.read'],
    });
  });

  it('needs the step-up when any of them is a step-up permission', () => {
    class C {
      @RequirePermission('ar.read', 'period.reopen')
      h() {}
      @RequirePermission('ar.read', 'bank.read')
      n() {}
    }
    expect(stepUpOf(C.prototype.h, C, routeAccess(C.prototype.h, C))).toBe(
      DEFAULT_STEP_UP_MAX_AGE_SECONDS,
    );
    expect(stepUpOf(C.prototype.n, C, routeAccess(C.prototype.n, C))).toBeNull();
  });

  it('refuses a repeated permission at declaration', () => {
    expect(() => RequirePermission('ar.read', 'ar.read')).toThrow(/twice/);
  });
});
