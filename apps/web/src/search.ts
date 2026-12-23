/**
 * Search validators that name every key they know (T-0462, DL-1645; T-0441 security review I-2).
 *
 * TanStack Router builds a match's search as `{ ...raw, ...validated }` (router-core 1.171.34,
 * `router.ts` matchRoutes), so a key that a `validateSearch` leaves out keeps its raw string in
 * `useSearch()`. `everyKey(keys, parse)` returns `parse`'s result with each of `keys` present —
 * `undefined` when `parse` dropped it — so the validated value always overrides the raw one.
 * The keys are recorded for the router test that checks every route (router-search.test.ts).
 *
 * Types: links and `navigate` keep `parse`'s optional shape (the input, tagged with TanStack's
 * `SearchSchemaInput`); pages read every key as `value | undefined`.
 */
import type { SearchSchemaInput } from '@tanstack/react-router';

export type EveryKey<K extends string, T extends Partial<Record<K, unknown>>> = {
  [P in K]: Exclude<T[P], undefined> | undefined;
};

type Validator = (search: Record<string, unknown>) => unknown;
const KEYS = new WeakMap<Validator, readonly string[]>();

export function everyKey<const K extends string, T extends Partial<Record<K, unknown>>>(
  keys: readonly K[],
  parse: (search: Record<string, unknown>) => T,
): (search: T & SearchSchemaInput) => EveryKey<K, T> {
  // At run time TanStack passes the raw search record; the input type only shapes links.
  const validate = (search: T & SearchSchemaInput): EveryKey<K, T> => {
    const parsed = parse(search as unknown as Record<string, unknown>);
    const out = {} as Record<K, unknown>;
    for (const k of keys) out[k] = Object.hasOwn(parsed, k) ? parsed[k] : undefined;
    return out as EveryKey<K, T>;
  };
  KEYS.set(validate as Validator, keys);
  return validate;
}

/** The keys a validator built by `everyKey` names, or undefined for any other function. */
export function searchKeysOf(validate: Validator): readonly string[] | undefined {
  return KEYS.get(validate);
}
