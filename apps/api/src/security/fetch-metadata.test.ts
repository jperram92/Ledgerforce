/**
 * Fetch Metadata download policy (T-0442, T-0391 security review L-2, ADR-0143 amendment,
 * DL-1587, RQ-0250 addendum). A cookie-authenticated download may be read by its own origin, by
 * a browser-initiated request (address bar, bookmark: `none`), by a user's click from another
 * site (a top-level navigation with user activation) and by clients without Fetch Metadata; a
 * script-driven cross-site or same-site navigation (a popup or window re-navigated from script) is
 * refused without fresh user activation. Correction (DL-1596): activation lasts about five
 * seconds, so one lured click still allows a short burst of probes; see ADR-0143 amendment 1 item 5.
 */
import { describe, expect, it } from 'vitest';
import { isSameOriginOrUserNavigation } from './fetch-metadata.ts';

const click = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};

describe('isSameOriginOrUserNavigation [T-0442]', () => {
  it('allows same-origin, browser-initiated and header-less (legacy or non-browser) requests', () => {
    expect(isSameOriginOrUserNavigation({})).toBe(true);
    expect(isSameOriginOrUserNavigation({ 'sec-fetch-site': 'same-origin' })).toBe(true);
    expect(isSameOriginOrUserNavigation({ 'sec-fetch-site': 'none' })).toBe(true);
    // A same-origin fetch() from the web app's own Download button.
    expect(
      isSameOriginOrUserNavigation({
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      }),
    ).toBe(true);
  });

  it('SS-PLAT-419 allows a user click from another site (the Salesforce link, review I-2)', () => {
    expect(isSameOriginOrUserNavigation(click)).toBe(true);
    expect(isSameOriginOrUserNavigation({ ...click, 'sec-fetch-site': 'same-site' })).toBe(true);
  });

  it('SS-PLAT-419 refuses a scripted cross-site or same-site navigation (review L-2)', () => {
    const { 'sec-fetch-user': _u, ...scripted } = click;
    expect(isSameOriginOrUserNavigation(scripted)).toBe(false);
    expect(isSameOriginOrUserNavigation({ ...scripted, 'sec-fetch-site': 'same-site' })).toBe(
      false,
    );
    // Not a top-level document navigation, even with the user flag.
    expect(isSameOriginOrUserNavigation({ ...click, 'sec-fetch-dest': 'iframe' })).toBe(false);
    expect(isSameOriginOrUserNavigation({ ...click, 'sec-fetch-dest': 'embed' })).toBe(false);
    expect(isSameOriginOrUserNavigation({ ...click, 'sec-fetch-mode': 'no-cors' })).toBe(false);
    // Only the structured-field true value counts.
    expect(isSameOriginOrUserNavigation({ ...click, 'sec-fetch-user': '?0' })).toBe(false);
    // An unknown or duplicated site value is treated as cross-site.
    expect(
      isSameOriginOrUserNavigation({ ...scripted, 'sec-fetch-site': 'same-origin, cross-site' }),
    ).toBe(false);
    expect(isSameOriginOrUserNavigation({ ...scripted, 'sec-fetch-site': 'weird' })).toBe(false);
  });
});
