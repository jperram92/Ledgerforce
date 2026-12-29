/**
 * Suppliers added in LedgerForce (T-0538 AC-5, ADR-0153 point 1, RQ-0273 Q1–Q2, DL-1852).
 *
 * A supplier is a party with the supplier role and a supplier posting profile (default
 * DOMESTIC_SUPPLIER). One business is one party with several roles, never a second record:
 * - the same ABN (normalised) as any party of the company is refused with the matches
 *   (PARTY_EXISTS) unless a reason is given (a division or GST branch with its own bank account,
 *   DL-1865); the reason is kept on the party and audited by the API;
 * - the same legal or trading name (case and spaces ignored), when either has no ABN, is refused
 *   with the matches unless the person confirms it is a different business;
 * - addSupplierRole gives an existing party (usually a customer) the supplier role and profile,
 *   only when the person confirms the record by its legal name (never merged on a match alone).
 * A party linked to a Salesforce Account keeps the fields the connector writes (legal name,
 * currency, billing address) read-only here (SALESFORCE_OWNED); the connector never removes the
 * supplier role or touches bank details. Archive and restore change the party's status (no
 * delete); a party that is also a customer is not archived from the supplier page.
 *
 * The bank status shown with a supplier is masked (last three characters only, design §6.6).
 * Runs in the caller's tenant transaction (RLS); the API checks permissions.
 */
import type { Database, PartyRole } from '@ledgerforce/db';
import { normaliseAbn, paymentEligibility } from '@ledgerforce/parties';
import { nameTextProblem } from '@ledgerforce/shared/guards';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export type SupplierErrorCode =
  | 'INVALID_SUPPLIER'
  | 'PARTY_EXISTS'
  | 'NOT_FOUND'
  | 'SALESFORCE_OWNED'
  | 'ALSO_A_CUSTOMER'
  | 'CONFIRM_RECORD'
  | 'PROFILE';

export interface PartyMatch {
  readonly partyId: string;
  readonly legalName: string;
  readonly tradingName: string | null;
  readonly abn: string | null;
  readonly roles: readonly PartyRole[];
  readonly status: 'active' | 'archived';
  readonly match: 'abn' | 'name';
}

export class SupplierError extends Error {
  readonly code: SupplierErrorCode;
  readonly problems: readonly string[];
  readonly matches: readonly PartyMatch[];
  constructor(
    code: SupplierErrorCode,
    message: string,
    extra: { problems?: string[]; matches?: PartyMatch[] } = {},
  ) {
    super(message);
    this.name = 'SupplierError';
    this.code = code;
    this.problems = extra.problems ?? [];
    this.matches = extra.matches ?? [];
  }
}

export interface SupplierAddress {
  readonly line1: string;
  readonly line2?: string;
  readonly city?: string;
  readonly state?: string;
  readonly postcode?: string;
  readonly country?: string;
}

export interface SupplierInput {
  readonly legalName: string;
  readonly tradingName?: string;
  /** Optional; checked with the ABN checksum. Without one, nothing is computed (RQ-0273 Q1). */
  readonly abn?: string;
  readonly address?: SupplierAddress;
  /** The person and address remittance advices go to (contact role `remittance`). */
  readonly remittanceContact?: { name: string; email: string };
  /** A supplier posting profile code of the company; default DOMESTIC_SUPPLIER. */
  readonly profileCode?: string;
  /** A name match is a different business (audited by the API). */
  readonly confirmDifferentBusiness?: boolean;
  /** Why a second party has an ABN already recorded (DL-1865); kept on the party. */
  readonly sameAbnReason?: string;
  /** The request's Idempotency-Key: a repeat returns the party it added (replayed). */
  readonly creationKey?: string;
}

export interface SupplierPatch {
  readonly legalName?: string;
  readonly tradingName?: string | null;
  readonly abn?: string | null;
  readonly address?: SupplierAddress;
  readonly remittanceContact?: { name: string; email: string };
  readonly profileCode?: string;
  /** Needed when the new ABN is already recorded for another party (DL-1865). */
  readonly sameAbnReason?: string;
}

export type BankStatus =
  | { readonly state: 'none' }
  | { readonly state: 'awaiting_verification' }
  | { readonly state: 'cooling_off'; readonly payableFrom: Date | null; readonly last3: string }
  | { readonly state: 'verified'; readonly last3: string };

export interface SupplierView {
  readonly partyId: string;
  readonly legalName: string;
  readonly tradingName: string | null;
  readonly abn: string | null;
  readonly abnMissing: boolean;
  /** Why this supplier shares an ABN already recorded (DL-1865); null otherwise. */
  readonly sameAbnReason: string | null;
  readonly roles: readonly PartyRole[];
  readonly status: 'active' | 'archived';
  readonly profileCode: string | null;
  readonly salesforceLinked: boolean;
  readonly address: (SupplierAddress & { country: string }) | null;
  readonly remittanceContact: { name: string; email: string | null } | null;
}

const EMAIL_RE =
  /^[^\s@<>(),;:"[\]\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const key = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

function nameProblem(
  label: string,
  v: string | undefined | null,
  required: boolean,
): string | null {
  if (v === undefined || v === null) return required ? `the ${label} is required` : null;
  if (v.trim() === '') return required ? `the ${label} is required` : null;
  if (v.trim().length > 200) return `the ${label} is at most 200 characters`;
  const p = nameTextProblem(v);
  return p ? `the ${label} ${p}` : null;
}

function addressProblems(a: SupplierAddress | undefined): string[] {
  if (!a) return [];
  const out: string[] = [];
  if (!a.line1.trim()) out.push('the address needs a street line');
  for (const [label, v] of [
    ['address', a.line1],
    ['address', a.line2],
    ['suburb', a.city],
    ['state', a.state],
    ['postcode', a.postcode],
  ] as const) {
    const p = v ? nameTextProblem(v) : null;
    if (p) out.push(`the ${label} ${p}`);
  }
  if (a.country !== undefined && !/^[A-Z]{2}$/.test(a.country)) {
    out.push('the country is a two-letter code such as AU');
  }
  return out;
}

function contactProblems(c: SupplierInput['remittanceContact']): string[] {
  if (!c) return [];
  const out: string[] = [];
  const n = nameProblem('remittance contact name', c.name, true);
  if (n) out.push(n);
  if (!EMAIL_RE.test(c.email.trim())) out.push('the remittance email is not an email address');
  return out;
}

const SAME_ABN_REASON_REQUIRED =
  'the reason for a second supplier with the same ABN is required (for example a division or GST branch with its own bank account)';

/** The same-ABN reason: undefined is none; given, it is 1–200 characters of name text. */
function reasonOf(v: string | undefined, problems: string[]): string | null {
  if (v === undefined) return null;
  if (v.trim() === '') {
    problems.push(SAME_ABN_REASON_REQUIRED);
    return null;
  }
  const n = nameProblem('reason for the same ABN', v, true);
  if (n) problems.push(n);
  return v.trim();
}

function abnOf(v: string | undefined | null, problems: string[]): string | null {
  if (v === undefined || v === null || v.trim() === '') return null;
  try {
    return normaliseAbn(v);
  } catch {
    problems.push('the ABN is not a valid ABN (11 digits with a valid checksum)');
    return null;
  }
}

async function profileId(trx: Trx, companyId: string, code: string | undefined): Promise<string> {
  const c = code ?? 'DOMESTIC_SUPPLIER';
  const row = await trx
    .selectFrom('app.party_posting_profile')
    .select('id')
    .where('company_id', '=', companyId)
    .where('code', '=', c)
    .where('kind', '=', 'supplier')
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!row) {
    throw new SupplierError('PROFILE', `${c} is not an active supplier posting profile`);
  }
  return row.id;
}

/** Parties of the company with this ABN, or (either without an ABN) this legal or trading name. */
export async function findPartyMatches(
  trx: Trx,
  companyId: string,
  c: { legalName: string; tradingName?: string | null; abn: string | null; except?: string },
): Promise<PartyMatch[]> {
  const names = [c.legalName, c.tradingName ?? ''].map(key).filter((x) => x !== '');
  const rows = (
    await sql<{
      id: string;
      legal_name: string;
      trading_name: string | null;
      abn: string | null;
      status: 'active' | 'archived';
      roles: PartyRole[];
    }>`
      SELECT p.id::text, p.legal_name, p.trading_name, p.abn, p.status,
             coalesce(array_agg(r.role ORDER BY r.role) FILTER (WHERE r.active), '{}') AS roles
        FROM app.party p
        LEFT JOIN app.party_role r ON r.tenant_id = p.tenant_id AND r.party_id = p.id
       WHERE p.company_id = ${companyId}::uuid
         AND (${c.except ?? null}::uuid IS NULL OR p.id <> ${c.except ?? null}::uuid)
         AND ((${c.abn}::text IS NOT NULL AND p.abn = ${c.abn})
           OR ((${c.abn}::text IS NULL OR p.abn IS NULL)
               AND (lower(regexp_replace(btrim(p.legal_name), '\\s+', ' ', 'g')) = ANY(${names}::text[])
                 OR lower(regexp_replace(btrim(coalesce(p.trading_name, '')), '\\s+', ' ', 'g')) = ANY(${names}::text[]))))
       GROUP BY p.id
       ORDER BY p.legal_name, p.id`.execute(trx)
  ).rows;
  return rows.map((r) => ({
    partyId: r.id,
    legalName: r.legal_name,
    tradingName: r.trading_name,
    abn: r.abn,
    roles: r.roles,
    status: r.status,
    match: c.abn !== null && r.abn === c.abn ? 'abn' : 'name',
  }));
}

async function setAddress(trx: Trx, companyId: string, partyId: string, a: SupplierAddress) {
  const values = {
    line1: a.line1.trim(),
    line2: a.line2?.trim() || null,
    city: a.city?.trim() || null,
    state: a.state?.trim() || null,
    postcode: a.postcode?.trim() || null,
    country: a.country ?? 'AU',
  };
  const existing = await trx
    .selectFrom('app.party_address')
    .select('id')
    .where('party_id', '=', partyId)
    .where('kind', '=', 'billing')
    .executeTakeFirst();
  if (existing) {
    await trx.updateTable('app.party_address').set(values).where('id', '=', existing.id).execute();
  } else {
    await trx
      .insertInto('app.party_address')
      .values({ company_id: companyId, party_id: partyId, kind: 'billing', ...values })
      .execute();
  }
}

/** The remittance contact: the party's active remittance contact is replaced (old role off). */
async function setRemittance(
  trx: Trx,
  companyId: string,
  partyId: string,
  c: { name: string; email: string },
) {
  await trx
    .updateTable('app.party_contact_role')
    .set({ active: false })
    .where('party_id', '=', partyId)
    .where('role', '=', 'remittance')
    .execute();
  const contact = await trx
    .insertInto('app.party_contact')
    .values({
      company_id: companyId,
      party_id: partyId,
      name: c.name.trim(),
      email: c.email.trim(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('app.party_contact_role')
    .values({
      company_id: companyId,
      party_id: partyId,
      contact_id: contact.id,
      role: 'remittance',
    })
    .execute();
}

/** Add a supplier (see the file comment). */
export async function createSupplier(
  trx: Trx,
  companyId: string,
  input: SupplierInput,
): Promise<{ partyId: string; replayed: boolean }> {
  const cid = companyId.toLowerCase();
  const problems: string[] = [];
  const n = nameProblem('legal name', input.legalName, true);
  if (n) problems.push(n);
  const t = nameProblem('trading name', input.tradingName, false);
  if (t) problems.push(t);
  const abn = abnOf(input.abn, problems);
  const reason = reasonOf(input.sameAbnReason, problems);
  problems.push(...addressProblems(input.address), ...contactProblems(input.remittanceContact));
  if (problems.length > 0) {
    throw new SupplierError(
      'INVALID_SUPPLIER',
      `the supplier cannot be added: ${problems.join('; ')}`,
      {
        problems,
      },
    );
  }
  // One add at a time per company, so two people cannot add the same business at once.
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`ap-supplier-add:${cid}`}))`.execute(trx);
  if (input.creationKey !== undefined) {
    const first = await trx
      .selectFrom('app.party')
      .select('id')
      .where('company_id', '=', cid)
      .where('creation_key', '=', input.creationKey)
      .executeTakeFirst();
    if (first) return { partyId: first.id, replayed: true };
  }
  const matches = await findPartyMatches(trx, cid, {
    legalName: input.legalName,
    tradingName: input.tradingName ?? null,
    abn,
  });
  const abnClash = matches.some((m) => m.match === 'abn');
  if (
    (abnClash && reason === null) ||
    (!abnClash && matches.length > 0 && !input.confirmDifferentBusiness)
  ) {
    throw new SupplierError(
      'PARTY_EXISTS',
      matches.some((m) => m.match === 'abn')
        ? `a business with ABN ${abn ?? ''} is already recorded: ${matches[0]?.legalName ?? ''}`
        : `a business named ${matches[0]?.legalName ?? ''} is already recorded`,
      {
        matches:
          matches.filter((m) => m.match === 'abn').length > 0
            ? matches.filter((m) => m.match === 'abn')
            : matches,
      },
    );
  }
  const profile = await profileId(trx, cid, input.profileCode);
  const party = await trx
    .insertInto('app.party')
    .values({
      company_id: cid,
      legal_name: input.legalName.trim(),
      trading_name: input.tradingName?.trim() || null,
      abn,
      supplier_profile_id: profile,
      creation_key: input.creationKey ?? null,
      same_abn_reason: abnClash ? reason : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('app.party_role')
    .values({ company_id: cid, party_id: party.id, role: 'supplier' })
    .execute();
  if (input.address) await setAddress(trx, cid, party.id, input.address);
  if (input.remittanceContact) await setRemittance(trx, cid, party.id, input.remittanceContact);
  return { partyId: party.id, replayed: false };
}

async function partyRow(trx: Trx, companyId: string, partyId: string) {
  if (!UUID_RE.test(partyId)) throw new SupplierError('NOT_FOUND', 'the supplier id is a uuid');
  const p = await trx
    .selectFrom('app.party')
    .selectAll()
    .where('company_id', '=', companyId.toLowerCase())
    .where('id', '=', partyId.toLowerCase())
    .executeTakeFirst();
  if (!p) throw new SupplierError('NOT_FOUND', `party ${partyId} is not in this company`);
  return p;
}

async function rolesOf(trx: Trx, partyId: string): Promise<PartyRole[]> {
  return (
    await trx
      .selectFrom('app.party_role')
      .select('role')
      .where('party_id', '=', partyId)
      .where('active', '=', true)
      .orderBy('role')
      .execute()
  ).map((r) => r.role);
}

/** Give an existing party the supplier role and a supplier profile (never a second record). */
export async function addSupplierRole(
  trx: Trx,
  companyId: string,
  partyId: string,
  c: { profileCode?: string; confirmLegalName?: string },
): Promise<void> {
  const p = await partyRow(trx, companyId, partyId);
  if (c.confirmLegalName === undefined || key(c.confirmLegalName) !== key(p.legal_name)) {
    throw new SupplierError(
      'CONFIRM_RECORD',
      `confirm the record by its legal name before it becomes a supplier: ${p.legal_name}`,
    );
  }
  if (p.status !== 'active') {
    throw new SupplierError('INVALID_SUPPLIER', `${p.legal_name} is archived; restore it first`, {
      problems: ['the party is archived'],
    });
  }
  const profile = await profileId(trx, p.company_id, c.profileCode);
  await trx
    .insertInto('app.party_role')
    .values({ company_id: p.company_id, party_id: p.id, role: 'supplier' })
    .onConflict((oc) => oc.columns(['tenant_id', 'party_id', 'role']).doUpdateSet({ active: true }))
    .execute();
  await trx
    .updateTable('app.party')
    .set({ supplier_profile_id: profile })
    .where('id', '=', p.id)
    .execute();
}

async function requireSupplier(trx: Trx, companyId: string, partyId: string) {
  const p = await partyRow(trx, companyId, partyId);
  const roles = await rolesOf(trx, p.id);
  if (!roles.includes('supplier')) {
    throw new SupplierError('NOT_FOUND', `${p.legal_name} is not a supplier`);
  }
  return { p, roles };
}

/** Change a supplier; Salesforce-owned fields of a linked party are refused. */
export async function updateSupplier(
  trx: Trx,
  companyId: string,
  partyId: string,
  patch: SupplierPatch,
): Promise<void> {
  const { p } = await requireSupplier(trx, companyId, partyId);
  if (p.salesforce_account_id !== null) {
    const owned: string[] = [];
    if (patch.legalName !== undefined && patch.legalName.trim() !== p.legal_name) {
      owned.push('the legal name comes from Salesforce; change it there');
    }
    if (patch.address !== undefined) {
      owned.push('the billing address comes from Salesforce; change it there');
    }
    if (owned.length > 0) {
      throw new SupplierError('SALESFORCE_OWNED', owned.join('; '), { problems: owned });
    }
  }
  const problems: string[] = [];
  if (patch.legalName !== undefined) {
    const n = nameProblem('legal name', patch.legalName, true);
    if (n) problems.push(n);
  }
  const t = nameProblem('trading name', patch.tradingName ?? undefined, false);
  if (t) problems.push(t);
  const abn = patch.abn === undefined ? undefined : abnOf(patch.abn, problems);
  const reason = reasonOf(patch.sameAbnReason, problems);
  problems.push(...addressProblems(patch.address), ...contactProblems(patch.remittanceContact));
  if (problems.length > 0) {
    throw new SupplierError(
      'INVALID_SUPPLIER',
      `the supplier cannot be changed: ${problems.join('; ')}`,
      {
        problems,
      },
    );
  }
  let sameAbn: string | null | undefined;
  if (abn !== undefined) sameAbn = null;
  if (abn) {
    const same = (
      await findPartyMatches(trx, p.company_id, { legalName: '', abn, except: p.id })
    ).filter((m) => m.match === 'abn');
    if (same.length > 0 && reason !== null) sameAbn = reason;
    else if (same.length > 0) {
      throw new SupplierError(
        'PARTY_EXISTS',
        `ABN ${abn} is already recorded for ${same[0]?.legalName ?? ''}`,
        {
          matches: same,
        },
      );
    }
  }
  const set = {
    ...(patch.legalName !== undefined ? { legal_name: patch.legalName.trim() } : {}),
    ...(patch.tradingName !== undefined ? { trading_name: patch.tradingName?.trim() || null } : {}),
    ...(abn !== undefined ? { abn, same_abn_reason: sameAbn ?? null } : {}),
    ...(patch.profileCode !== undefined
      ? { supplier_profile_id: await profileId(trx, p.company_id, patch.profileCode) }
      : {}),
  };
  if (Object.keys(set).length > 0) {
    await trx.updateTable('app.party').set(set).where('id', '=', p.id).execute();
  }
  if (patch.address) await setAddress(trx, p.company_id, p.id, patch.address);
  if (patch.remittanceContact)
    await setRemittance(trx, p.company_id, p.id, patch.remittanceContact);
}

/** Archive a supplier (no delete). A party that is also a customer is archived from its customer side. */
export async function archiveSupplier(trx: Trx, companyId: string, partyId: string): Promise<void> {
  const { p, roles } = await requireSupplier(trx, companyId, partyId);
  if (roles.includes('customer')) {
    throw new SupplierError(
      'ALSO_A_CUSTOMER',
      `${p.legal_name} is also a customer; archiving it here would hide the customer too`,
    );
  }
  await trx.updateTable('app.party').set({ status: 'archived' }).where('id', '=', p.id).execute();
}

export async function restoreSupplier(trx: Trx, companyId: string, partyId: string): Promise<void> {
  const { p } = await requireSupplier(trx, companyId, partyId);
  await trx.updateTable('app.party').set({ status: 'active' }).where('id', '=', p.id).execute();
}

async function viewOf(trx: Trx, ids: readonly string[]): Promise<SupplierView[]> {
  if (ids.length === 0) return [];
  const rows = (
    await sql<{
      id: string;
      legal_name: string;
      trading_name: string | null;
      abn: string | null;
      same_abn_reason: string | null;
      status: 'active' | 'archived';
      salesforce_account_id: string | null;
      profile_code: string | null;
      roles: PartyRole[];
      line1: string | null;
      line2: string | null;
      city: string | null;
      state: string | null;
      postcode: string | null;
      country: string | null;
      contact_name: string | null;
      contact_email: string | null;
    }>`
      SELECT p.id::text, p.legal_name, p.trading_name, p.abn, p.same_abn_reason, p.status,
             p.salesforce_account_id,
             pp.code AS profile_code,
             (SELECT coalesce(array_agg(r.role ORDER BY r.role), '{}') FROM app.party_role r
               WHERE r.tenant_id = p.tenant_id AND r.party_id = p.id AND r.active) AS roles,
             a.line1, a.line2, a.city, a.state, a.postcode, a.country,
             c.name AS contact_name, c.email AS contact_email
        FROM app.party p
        LEFT JOIN app.party_posting_profile pp ON pp.tenant_id = p.tenant_id AND pp.id = p.supplier_profile_id
        LEFT JOIN app.party_address a ON a.tenant_id = p.tenant_id AND a.party_id = p.id AND a.kind = 'billing'
        LEFT JOIN LATERAL (
          SELECT k.name, k.email FROM app.party_contact_role cr
            JOIN app.party_contact k ON k.tenant_id = cr.tenant_id AND k.id = cr.contact_id
           WHERE cr.tenant_id = p.tenant_id AND cr.party_id = p.id AND cr.role = 'remittance'
             AND cr.active AND k.status = 'active'
           ORDER BY k.created_at DESC, k.id DESC LIMIT 1) c ON true
       WHERE p.id = ANY(${[...ids]}::uuid[])
       ORDER BY lower(p.legal_name), p.id`.execute(trx)
  ).rows;
  return rows.map((r) => ({
    partyId: r.id,
    legalName: r.legal_name,
    tradingName: r.trading_name,
    abn: r.abn,
    abnMissing: r.abn === null,
    sameAbnReason: r.same_abn_reason,
    roles: r.roles,
    status: r.status,
    profileCode: r.profile_code,
    salesforceLinked: r.salesforce_account_id !== null,
    address:
      r.line1 === null
        ? null
        : {
            line1: r.line1,
            ...(r.line2 ? { line2: r.line2 } : {}),
            ...(r.city ? { city: r.city } : {}),
            ...(r.state ? { state: r.state } : {}),
            ...(r.postcode ? { postcode: r.postcode } : {}),
            country: r.country ?? 'AU',
          },
    remittanceContact:
      r.contact_name === null ? null : { name: r.contact_name, email: r.contact_email },
  }));
}

export async function getSupplier(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<SupplierView> {
  const { p } = await requireSupplier(trx, companyId, partyId);
  const [v] = await viewOf(trx, [p.id]);
  if (!v) throw new SupplierError('NOT_FOUND', `party ${partyId} is not in this company`);
  return v;
}

/** The company's suppliers by name (at most 500); archived ones only when asked. */
export async function listSuppliers(
  trx: Trx,
  companyId: string,
  c: { includeArchived?: boolean },
): Promise<SupplierView[]> {
  const ids = (
    await sql<{ id: string }>`
      SELECT p.id::text FROM app.party p
       WHERE p.company_id = ${companyId.toLowerCase()}::uuid
         AND (${c.includeArchived === true} OR p.status = 'active')
         AND EXISTS (SELECT 1 FROM app.party_role r
                      WHERE r.tenant_id = p.tenant_id AND r.party_id = p.id
                        AND r.role = 'supplier' AND r.active)
       ORDER BY lower(p.legal_name), p.id LIMIT 500`.execute(trx)
  ).rows.map((r) => r.id);
  return viewOf(trx, ids);
}

/** The masked bank status of a supplier (for callers allowed to read bank details). */
export async function supplierBankStatus(trx: Trx, partyId: string): Promise<BankStatus> {
  const [e] = await paymentEligibility(trx, [partyId]);
  const account = await trx
    .selectFrom('app.party_bank_account')
    .select(['account_number_last3', 'status'])
    .where('party_id', '=', partyId)
    .where('status', 'in', ['active', 'pending_verification'])
    .orderBy('created_at', 'desc')
    .execute();
  const active = account.find((a) => a.status === 'active');
  if (e?.eligible && active) return { state: 'verified', last3: active.account_number_last3 };
  if (e?.reason === 'BANK_DETAILS_COOLING_OFF' && active) {
    return { state: 'cooling_off', payableFrom: e.payableFrom, last3: active.account_number_last3 };
  }
  if (account.some((a) => a.status === 'pending_verification'))
    return { state: 'awaiting_verification' };
  return { state: 'none' };
}
