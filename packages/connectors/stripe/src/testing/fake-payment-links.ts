/**
 * An in-process fake of the Stripe endpoints the payment-link flow uses (T-0501, RQ-0265), passed to
 * `new StripeClient({ http })`. Test use only: the network is never contacted, and the bearer key
 * is never stored (only whether a test-mode bearer was sent).
 *
 * - `POST /v1/payment_links` creates a link. Replaying an Idempotency-Key returns the first response,
 *   as Stripe does, even when that link has been deactivated since (RQ-0265 F8).
 * - `POST /v1/payment_links/:id` with `active=false` deactivates a link.
 * - `GET /v1/checkout/sessions?payment_link=…&status=open&limit=100` lists a link's open sessions.
 * - `POST /v1/checkout/sessions/:id/expire` expires an open session; a session in `reject400`
 *   answers a 400 and stays open (security review L1).
 * - `GET /v1/checkout/sessions/:id` reads a session (its status).
 * - `GET /v1/payment_links/:id` reads a link (404 for one it does not know).
 *
 * `mode` makes every request answer a 500 (`error`), never answer until the client's deadline
 * aborts it (`hang`), or answer 200 but lose the connection while the body is read (`cut`, review
 * L3). With `storeErrors`, a 500 answered to a POST with an Idempotency-Key is stored under that
 * key and replayed to the same key later, whatever the mode (review L2: what a fixed key risks).
 * `onRequest` runs before each answer.
 */
import type { HttpPost } from '../client.ts';

export interface FakeLink {
  readonly id: string;
  readonly url: string;
  active: boolean;
  readonly amountCents: string;
  readonly currency: string;
  readonly inactiveMessage: string | null;
}

export interface FakeSession {
  readonly id: string;
  readonly paymentLink: string;
  status: 'open' | 'expired' | 'complete';
}

export interface FakeRequest {
  readonly method: 'POST' | 'GET';
  readonly path: string;
  readonly idempotencyKey: string | null;
  readonly testBearer: boolean;
  readonly form: Record<string, string>;
}

export interface FakeStripeLinks {
  readonly http: HttpPost;
  readonly requests: FakeRequest[];
  readonly links: Map<string, FakeLink>;
  readonly sessions: Map<string, FakeSession>;
  mode: 'ok' | 'error' | 'hang' | 'cut';
  /** Replay a stored 500 to a POST that repeats its Idempotency-Key (L2). */
  storeErrors: boolean;
  /** Sessions whose expire answers a 400 while they stay open (L1). */
  readonly reject400: Set<string>;
  onRequest: (r: FakeRequest) => void | Promise<void>;
  /** A customer opens the link's checkout page: an open session. */
  openSession(linkId: string): string;
  /** POSTs to this path prefix (e.g. '/v1/payment_links'). */
  posts(prefix: string): FakeRequest[];
}

const json = (status: number, body: unknown) => ({
  status,
  text: async () => JSON.stringify(body),
});

function parseForm(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(s)) out[k] = v;
  return out;
}

export function fakeStripePaymentLinks(): FakeStripeLinks {
  const links = new Map<string, FakeLink>();
  const sessions = new Map<string, FakeSession>();
  const replay = new Map<string, unknown>();
  const requests: FakeRequest[] = [];
  let n = 0;
  const fake: FakeStripeLinks = {
    requests,
    links,
    sessions,
    mode: 'ok',
    storeErrors: false,
    reject400: new Set<string>(),
    onRequest: () => undefined,
    openSession(linkId) {
      n++;
      const id = `cs_test_fake${String(n)}`;
      sessions.set(id, { id, paymentLink: linkId, status: 'open' });
      return id;
    },
    posts: (prefix) => requests.filter((r) => r.method === 'POST' && r.path.startsWith(prefix)),
    http: async (url, init) => {
      const u = new URL(url);
      const auth = init.headers['authorization'] ?? '';
      const req: FakeRequest = {
        method: init.method,
        path: u.pathname,
        idempotencyKey: init.headers['idempotency-key'] ?? null,
        testBearer: /^Bearer sk_test_\S+$/.test(auth),
        form: init.method === 'GET' ? parseForm(u.search.slice(1)) : parseForm(init.body ?? ''),
      };
      requests.push(req);
      await fake.onRequest(req);
      if (fake.mode === 'hang') {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      const key = req.idempotencyKey;
      const stored = req.method === 'POST' && key ? replay.get(`${req.path}|${key}`) : undefined;
      if (stored !== undefined) {
        const { status, body } = stored as { status: number; body: unknown };
        return json(status, body);
      }
      if (fake.mode === 'error') {
        const outage = {
          error: { type: 'api_error', code: 'fake_outage', message: 'fake outage' },
        };
        if (fake.storeErrors && req.method === 'POST' && key) {
          replay.set(`${req.path}|${key}`, { status: 500, body: outage });
        }
        return json(500, outage);
      }
      if (fake.mode === 'cut') {
        return {
          status: 200,
          text: async () => {
            throw new TypeError('terminated');
          },
        };
      }
      if (!req.testBearer) return json(401, { error: { type: 'invalid_request_error' } });
      const remember = (body: unknown) => {
        if (key) replay.set(`${req.path}|${key}`, { status: 200, body });
        return json(200, body);
      };
      const linkBody = (l: FakeLink) => ({
        id: l.id,
        object: 'payment_link',
        url: l.url,
        active: l.active,
        livemode: false,
      });
      if (req.method === 'POST' && req.path === '/v1/payment_links') {
        n++;
        const l: FakeLink = {
          id: `plink_fake${String(n)}`,
          url: `https://buy.stripe.com/test_fake${String(n)}`,
          active: true,
          amountCents: req.form['line_items[0][price_data][unit_amount]'] ?? '',
          currency: req.form['line_items[0][price_data][currency]'] ?? '',
          inactiveMessage: req.form['inactive_message'] ?? null,
        };
        links.set(l.id, l);
        return remember(linkBody(l));
      }
      const plink = /^\/v1\/payment_links\/(plink_[A-Za-z0-9]+)$/.exec(req.path);
      if (req.method === 'GET' && plink) {
        const l = links.get(plink[1] ?? '');
        if (!l)
          return json(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
        return json(200, linkBody(l));
      }
      if (req.method === 'POST' && plink) {
        const l = links.get(plink[1] ?? '');
        if (!l)
          return json(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
        if (req.form['active'] === 'false') l.active = false;
        return remember(linkBody(l));
      }
      if (req.method === 'GET' && req.path === '/v1/checkout/sessions') {
        const data = [...sessions.values()]
          .filter(
            (s) =>
              s.paymentLink === req.form['payment_link'] &&
              (req.form['status'] === undefined || s.status === req.form['status']),
          )
          .map((s) => ({
            id: s.id,
            object: 'checkout.session',
            status: s.status,
            payment_link: s.paymentLink,
            livemode: false,
          }));
        return json(200, { object: 'list', data, has_more: false, url: '/v1/checkout/sessions' });
      }
      const cs = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)\/expire$/.exec(req.path);
      if (req.method === 'POST' && cs) {
        const s = sessions.get(cs[1] ?? '');
        if (!s)
          return json(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
        if (fake.reject400.has(s.id)) {
          return json(400, {
            error: { type: 'invalid_request_error', code: 'fake_other_400' },
          });
        }
        if (s.status !== 'open') {
          return json(400, {
            error: { type: 'invalid_request_error', code: 'checkout_session_not_open' },
          });
        }
        s.status = 'expired';
        return remember({
          id: s.id,
          object: 'checkout.session',
          status: 'expired',
          livemode: false,
        });
      }
      const one = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(req.path);
      if (req.method === 'GET' && one) {
        const s = sessions.get(one[1] ?? '');
        if (!s)
          return json(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
        return json(200, {
          id: s.id,
          object: 'checkout.session',
          status: s.status,
          payment_link: s.paymentLink,
          livemode: false,
        });
      }
      return json(404, { error: { type: 'invalid_request_error', code: 'unknown_path' } });
    },
  };
  return fake;
}
