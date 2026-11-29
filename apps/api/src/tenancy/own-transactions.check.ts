import { Injectable, RequestMethod, type OnModuleInit, type Type } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { DiscoveryService } from '@nestjs/core';
import { sodOf } from '../sod/sod.decorator.ts';
import { ownTransactionsOf } from './own-transactions.decorator.ts';

const READ = new Set<RequestMethod>([RequestMethod.GET, RequestMethod.HEAD, RequestMethod.OPTIONS]);

/**
 * Every handler of `controllers` that uses @OwnTransactions where it is not allowed (ADR-0108 and
 * its T-0256 addendum): with a route method other than GET, HEAD or OPTIONS (ALL included), or
 * with @SoD. Such a route would lose the request audit row, the SoD check and record, and the
 * single-transaction rollback. Each entry reads `Class.method (METHOD[, @SoD])`.
 */
export function ownTransactionsMisuse(controllers: readonly Type[]): string[] {
  const out: string[] = [];
  for (const cls of controllers) {
    // Security review r14 L5: Nest mounts inherited route methods too, so walk the prototype
    // chain (nearest definition wins, as for a call) and read descriptors, never running a getter.
    const seen = new Set<string>();
    const handlers: [string, unknown][] = [];
    for (
      let proto: object | null = cls.prototype as object;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor' || seen.has(key)) continue;
        seen.add(key);
        handlers.push([key, Object.getOwnPropertyDescriptor(proto, key)?.value]);
      }
    }
    for (const [key, handler] of handlers) {
      if (typeof handler !== 'function' || !ownTransactionsOf(handler)) continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined) continue; // not a route: the decorator has no effect
      const mutating = !READ.has(method);
      const sod = sodOf(handler) !== undefined;
      if (mutating || sod) {
        out.push(`${cls.name}.${key} (${RequestMethod[method]}${sod ? ', @SoD' : ''})`);
      }
    }
  }
  return out;
}

/**
 * Bootstrap check (T-0256, security review r13 M1): walks the controllers actually mounted and
 * refuses to start the API when one misuses @OwnTransactions. `app.listen()` runs it (OnModuleInit)
 * before the HTTP server listens. TenantInterceptor keeps its per-request refusal as well.
 */
@Injectable()
export class OwnTransactionsCheck implements OnModuleInit {
  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit(): void {
    const controllers = this.discovery
      .getControllers()
      .map((w) => w.metatype)
      .filter((t): t is Type => typeof t === 'function');
    const bad = ownTransactionsMisuse(controllers);
    if (bad.length > 0) {
      throw new Error(
        `@OwnTransactions is only for GET, HEAD or OPTIONS routes without @SoD (ADR-0108): ${bad.join(', ')}`,
      );
    }
  }
}
