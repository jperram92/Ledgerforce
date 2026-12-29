/**
 * SS-PLAT-211 — the API refuses to start when a route misuses @OwnTransactions (T-0256 AC-2,
 * security review r13 M1, RQ-0196 F1, ADR-0108 addendum). Only GET, HEAD or OPTIONS handlers
 * without @SoD may run their own transactions; anything else would lose the request audit row,
 * the SoD check and the single-transaction rollback. The check walks the mounted controllers
 * (Nest DiscoveryService) on bootstrap; the per-request refusal stays as defence in depth.
 */
import 'reflect-metadata';
import { Controller, Delete, Get, Head, Options, Patch, Post, Put, All } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { API_CONTROLLERS, createApi } from '../app.ts';
import { AnyMember, RequirePermission } from '../authz/permission.decorator.ts';
import { fromBody, SoD } from '../sod/sod.decorator.ts';
import { OwnTransactions } from './own-transactions.decorator.ts';
import { CommitPoint } from './commit-point.decorator.ts';
import {
  commitPointMisuse,
  commitPointRoutes,
  MUTATING_OWN_TRANSACTION_ROUTES,
  mutatingOwnTransactionRoutes,
  OwnTransactionsCheck,
  ownTransactionsMisuse,
} from './own-transactions.check.ts';

@Controller('t256-good')
@AnyMember()
class GoodController {
  @Get('a')
  @OwnTransactions()
  a(): string {
    return 'a';
  }

  @Head('b')
  @OwnTransactions()
  b(): string {
    return 'b';
  }

  @Options('c')
  @OwnTransactions()
  c(): string {
    return 'c';
  }

  /** Not marked: a mutating route with the normal single transaction is fine. */
  @Post('d')
  d(): string {
    return 'd';
  }
}

@Controller('t256-bad')
@AnyMember()
class MutatingController {
  @Post('post')
  @OwnTransactions()
  post(): string {
    return 'post';
  }

  @Put('put')
  @OwnTransactions()
  put(): string {
    return 'put';
  }

  @Patch('patch')
  @OwnTransactions()
  patch(): string {
    return 'patch';
  }

  @Delete('delete')
  @OwnTransactions()
  remove(): string {
    return 'delete';
  }

  @All('all')
  @OwnTransactions()
  all(): string {
    return 'all';
  }
}

@Controller('t256-sod')
class SodController256 {
  @Get('approve')
  @RequirePermission('ap.bill.approve')
  @SoD('bill.approve', fromBody('id'))
  @OwnTransactions()
  approve(): string {
    return 'approve';
  }

  /** Decorator order must not matter. */
  @Get('approve2')
  @RequirePermission('ap.bill.approve')
  @OwnTransactions()
  @SoD('bill.approve', fromBody('id'))
  approve2(): string {
    return 'approve2';
  }
}

describe('SS-PLAT-211: the API refuses to start on a misused @OwnTransactions route', () => {
  it('SS-PLAT-211 GET, HEAD and OPTIONS handlers without @SoD pass, as does every real controller', () => {
    expect(ownTransactionsMisuse([GoodController])).toEqual([]);
    expect(ownTransactionsMisuse(API_CONTROLLERS)).toEqual([]);
  });

  it('SS-PLAT-211 each mutating method (POST, PUT, PATCH, DELETE, ALL) is named', () => {
    expect(ownTransactionsMisuse([MutatingController])).toEqual([
      'MutatingController.post (POST)',
      'MutatingController.put (PUT)',
      'MutatingController.patch (PATCH)',
      'MutatingController.remove (DELETE)',
      'MutatingController.all (ALL)',
    ]);
  });

  it('SS-PLAT-211 a read route with @SoD is named, whichever decorator comes first', () => {
    expect(ownTransactionsMisuse([SodController256])).toEqual([
      'SodController256.approve (GET, @SoD)',
      'SodController256.approve2 (GET, @SoD)',
    ]);
  });

  it('SS-PLAT-211 bootstrap walks the mounted controllers and throws, naming the routes', async () => {
    const good = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: [GoodController],
      providers: [OwnTransactionsCheck],
    }).compile();
    const okApp = good.createNestApplication({ logger: false });
    await expect(okApp.init()).resolves.toBe(okApp);
    await okApp.close();

    const bad = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: [GoodController, SodController256],
      providers: [OwnTransactionsCheck],
    }).compile();
    const badApp = bad.createNestApplication({ logger: false });
    await expect(badApp.init()).rejects.toThrow(
      /@OwnTransactions is only for GET, HEAD or OPTIONS routes without @SoD \(ADR-0108\): SodController256\.approve \(GET, @SoD\), SodController256\.approve2 \(GET, @SoD\)/,
    );
    await badApp.close();
  });

  it('SS-PLAT-211 createApi does not listen when a mounted controller misuses it', async () => {
    await expect(
      createApi({
        // Never connected: the check runs before the HTTP server listens or any query.
        databaseUrl: 'postgres://nobody@127.0.0.1:1/none',
        testControllers: [MutatingController],
      }),
    ).rejects.toThrow(/MutatingController\.post \(POST\)/);
  });
});

/** Security review r14 L5: a route inherited from a base class is mounted by Nest too. */
class BaseRoutes256 {
  @Post('inherited')
  @OwnTransactions()
  inherited(): string {
    return 'inherited';
  }

  /** A getter on the prototype chain must never be run by the check. */
  get boom(): string {
    throw new Error('the check ran a getter');
  }
}

@Controller('t256-child')
@AnyMember()
class ChildController256 extends BaseRoutes256 {
  @Get('own')
  @OwnTransactions()
  own(): string {
    return 'own';
  }

  /** An override is reported once, under the subclass, with its own method. */
  @Put('inherited')
  @OwnTransactions()
  override inherited(): string {
    return 'overridden';
  }

  get alsoBoom(): string {
    throw new Error('the check ran a getter');
  }
}

@Controller('t256-child2')
@AnyMember()
class OnlyInheritsController256 extends BaseRoutes256 {}

describe('SS-PLAT-211 security review r14 L5: inherited routes are checked, getters never run', () => {
  it('SS-PLAT-211 L5 a misused route inherited from a base class is named; an override once; getters are not invoked', () => {
    expect(ownTransactionsMisuse([OnlyInheritsController256])).toEqual([
      'OnlyInheritsController256.inherited (POST)',
    ]);
    expect(ownTransactionsMisuse([ChildController256])).toEqual([
      'ChildController256.inherited (PUT)',
    ]);
  });
});

/** T-0265 security review r15 M1: @CommitPoint (ADR-0119 addendum) is allow-listed and checked. */
@Controller('t265-cp-good')
@AnyMember()
class CommitPointGood265 {
  @Post('a')
  @CommitPoint('ADR-0119 test')
  a(): string {
    return 'a';
  }

  @Put('b')
  @CommitPoint('ADR-0119 test')
  b(): string {
    return 'b';
  }
}

@Controller('t265-cp-bad')
@AnyMember()
class CommitPointBad265 {
  @Get('read')
  @CommitPoint('ADR-0119 test')
  read(): string {
    return 'read';
  }

  @Post('sod')
  @RequirePermission('ap.bill.approve')
  @SoD('bill.approve', fromBody('id'))
  @CommitPoint('ADR-0119 test')
  sod(): string {
    return 'sod';
  }

  @Get('own')
  @OwnTransactions()
  @CommitPoint('ADR-0119 test')
  own(): string {
    return 'own';
  }
}

class CommitPointBase265 {
  @Head('inherited')
  @CommitPoint('ADR-0119 test')
  inherited(): string {
    return 'inherited';
  }
}

@Controller('t265-cp-child')
@AnyMember()
class CommitPointChild265 extends CommitPointBase265 {}

describe('SS-PLAT-222 r15 M1: @CommitPoint is allow-listed and refused where it does not belong', () => {
  it('SS-PLAT-222 M1 the only real route with a commit point is BillsMailboxController.test', () => {
    expect(commitPointRoutes(API_CONTROLLERS)).toEqual(['BillsMailboxController.test']);
    expect(commitPointMisuse(API_CONTROLLERS)).toEqual([]);
  });

  it('SS-PLAT-222 M1 mutating routes without @SoD may declare it', () => {
    expect(commitPointMisuse([CommitPointGood265])).toEqual([]);
    expect(commitPointRoutes([CommitPointGood265])).toEqual([
      'CommitPointGood265.a',
      'CommitPointGood265.b',
    ]);
  });

  it('SS-PLAT-222 M1 a read route, an @SoD route, an @OwnTransactions route and an inherited read route are named', () => {
    expect(commitPointMisuse([CommitPointBad265, CommitPointChild265])).toEqual([
      'CommitPointBad265.read (GET)',
      'CommitPointBad265.sod (POST, @SoD)',
      'CommitPointBad265.own (GET, @OwnTransactions)',
      'CommitPointChild265.inherited (HEAD)',
    ]);
  });

  it('SS-PLAT-222 M1 bootstrap refuses to start with a misused @CommitPoint', async () => {
    const bad = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: [CommitPointGood265, CommitPointBad265],
      providers: [OwnTransactionsCheck],
    }).compile();
    const badApp = bad.createNestApplication({ logger: false });
    await expect(badApp.init()).rejects.toThrow(
      /@CommitPoint is only for mutating routes without @SoD or @OwnTransactions \(ADR-0119\): CommitPointBad265\.read \(GET\), CommitPointBad265\.sod \(POST, @SoD\), CommitPointBad265\.own \(GET, @OwnTransactions\)/,
    );
    await badApp.close();
    await expect(
      createApi({
        databaseUrl: 'postgres://nobody@127.0.0.1:1/none',
        testControllers: [CommitPointChild265],
      }),
    ).rejects.toThrow(/CommitPointChild265\.inherited \(HEAD\)/);
  });
});

/**
 * DL-1855 (T-0518 security review 1 L7, ADR-0108 amendment): a mutating route may run its own
 * transactions only with `{ mutating: true }`, without @SoD, and only when it is on the pinned
 * allow-list (the two Salesforce routes that wait for a token exchange).
 */
@Controller('t518-own-mutating')
@AnyMember()
class MutatingOwn518 {
  @Post('unlisted')
  @OwnTransactions({ mutating: true })
  unlisted(): string {
    return 'unlisted';
  }

  @Post('sod')
  @RequirePermission('ap.bill.approve')
  @SoD('bill.approve', fromBody('id'))
  @OwnTransactions({ mutating: true })
  sod(): string {
    return 'sod';
  }
}

describe('DL-1855: mutating @OwnTransactions routes are allow-listed [T-0518]', () => {
  it('the only real mutating routes with their own transactions are the Salesforce connect and check', () => {
    expect(mutatingOwnTransactionRoutes(API_CONTROLLERS)).toEqual([
      'SalesforceConnectionController.connect',
      'SalesforceConnectionController.check',
    ]);
    expect([...MUTATING_OWN_TRANSACTION_ROUTES]).toEqual([
      'SalesforceConnectionController.connect',
      'SalesforceConnectionController.check',
    ]);
  });

  it('a mutating route that is not on the list, or that has @SoD, is named even with the flag', () => {
    expect(ownTransactionsMisuse([MutatingOwn518])).toEqual([
      'MutatingOwn518.unlisted (POST, not allow-listed)',
      'MutatingOwn518.sod (POST, @SoD, not allow-listed)',
    ]);
  });
});
