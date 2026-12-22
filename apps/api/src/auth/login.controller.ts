import { Controller, Get, HttpException, Inject, Param, Query, Req, Res } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { requestIdOf } from '../audit/request-id.ts';
import { Public } from '../tenancy/public.decorator.ts';
import {
  AUTH_REQUEST_TTL_SECONDS,
  LoginError,
  parseOidcCookie,
  type OidcService,
} from './oidc.service.ts';
import {
  bindReturnPath,
  boundReturnPath,
  RETURN_TO_COOKIE,
  sameOriginReturnPath,
} from './return-to.ts';
import { SESSION_COOKIE, readCookie, readCookies } from './session-tenant-resolver.ts';

export const OIDC_SERVICE = Symbol('OIDC_SERVICE');
export const OIDC_COOKIE = 'lf_oidc';
export const OIDC_COOKIE_PATH = '/auth';

const STATUS: Record<LoginError['reason'], number> = {
  not_found: 404,
  invalid_request: 400,
  login_failed: 400,
  not_invited: 403,
  step_up_mismatch: 403,
  mfa_required: 403,
  mfa_enrolment_required: 403,
};

function decodeCookie(v: string | undefined): string | null {
  if (v === undefined) return null;
  try {
    return decodeURIComponent(v);
  } catch {
    return null;
  }
}

function refuse(e: unknown): never {
  if (e instanceof LoginError) throw new HttpException({ error: e.reason }, STATUS[e.reason]);
  throw e;
}

/**
 * OIDC login (ADR-0016). Both routes are public: no tenant is known before the slug (login) or
 * before the lf_oidc cookie is matched against a pre-auth row under its tenant's RLS (callback).
 */
@Controller()
export class LoginController {
  constructor(@Inject(OIDC_SERVICE) private readonly oidc: OidcService) {}

  private cookie(extra: CookieOptions): CookieOptions {
    return { httpOnly: true, sameSite: 'lax', secure: this.oidc.secureCookies, ...extra };
  }

  /**
   * `return_to` (T-0441, DL-1608): where to land after sign-in, only a same-origin relative path
   * (review I-4), refused with 400 before the IdP is contacted. It travels in `lf_return_to`
   * (login rows of app.auth_request cannot hold it, migration 0019), bound to this login's state
   * (T-0462, DL-1643); without it any old one is cleared.
   */
  @Public()
  @Get('t/:slug/auth/login')
  async login(
    @Param('slug') slug: string,
    @Query('return_to') returnTo: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const back = returnTo === undefined ? null : sameOriginReturnPath(returnTo);
    if (returnTo !== undefined && back === null) {
      throw new HttpException({ error: 'invalid_request' }, 400);
    }
    const { location, cookie } = await this.oidc.begin(slug).catch(refuse);
    const state = parseOidcCookie(cookie)?.state;
    if (state === undefined) throw new Error('begin() returned a malformed lf_oidc value');
    const preAuth = { path: OIDC_COOKIE_PATH, maxAge: AUTH_REQUEST_TTL_SECONDS * 1000 };
    res.cookie(OIDC_COOKIE, cookie, this.cookie(preAuth));
    if (back === null) res.clearCookie(RETURN_TO_COOKIE, this.cookie({ path: OIDC_COOKIE_PATH }));
    else res.cookie(RETURN_TO_COOKIE, bindReturnPath(state, back), this.cookie(preAuth)); // URI-encoded
    res.redirect(302, location);
  }

  @Public()
  @Get('auth/callback')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    // The token request must name the registered redirect URI, so rebuild it from the public URL.
    const q = req.originalUrl.indexOf('?');
    const callbackUrl = new URL(this.oidc.redirectUri + (q >= 0 ? req.originalUrl.slice(q) : ''));
    // Both pre-auth cookies belong to this one transaction: cleared whether it succeeds or fails
    // (T-0462, DL-1643, review I-1). The headers are only sent with the redirect or the error.
    res.clearCookie(OIDC_COOKIE, this.cookie({ path: OIDC_COOKIE_PATH }));
    res.clearCookie(RETURN_TO_COOKIE, this.cookie({ path: OIDC_COOKIE_PATH }));
    const result = await this.oidc
      .complete(
        readCookie(req, OIDC_COOKIE),
        callbackUrl,
        {
          ip: req.ip ? req.ip.replace(/^::ffff:/, '') : null,
          userAgent: req.headers['user-agent'] ?? null,
          requestId: requestIdOf(req) ?? null,
        },
        readCookie(req, SESSION_COOKIE),
      )
      .catch(refuse);
    // A login goes back to its lf_return_to only when the value is bound to the state complete()
    // has just proved (DL-1643): a planted cookie, unbound or from another login, in any order, is
    // ignored, and the path is checked again (DL-1608); otherwise /.
    const state = callbackUrl.searchParams.get('state') ?? '';
    const loginReturn = boundReturnPath(
      readCookies(req, RETURN_TO_COOKIE).map(decodeCookie),
      state,
    );
    // Login: a new session. Step-up: the session was rotated (ADR-0087, ASVS 5.0 7.2.4); the old
    // cookie no longer works, so the browser gets the new one before it goes back to return_to.
    res.cookie(SESSION_COOKIE, result.cookie, this.cookie({ path: '/' }));
    res.redirect(303, result.kind === 'step_up' ? result.returnTo : (loginReturn ?? '/'));
  }
}
