/**
 * Tenant storage routing: the one place that turns "which site is this
 * request for" into "which storage may it touch".
 *
 * Today every site lives in the shared D1 and the target is just its
 * `site_id`. Phase 3 of the scale plan (docs/SCALE_ARCHITECTURE.md) moves a
 * site's rows into a per-site Durable Object; the target then also names that
 * object (`env.TENANT_STORE.idFromName(target.doName)`). Callers that go
 * through this module get that switch for free.
 *
 * The invariant: a request resolved to site A can only ever reach storage
 * named for A. The target is derived ONLY from the resolved site, which comes
 * from the request hostname via `resolveSiteIdForHostname` (the same lookup
 * the request hook uses). Headers, query params, cookies and body never enter
 * into it. `tenant-storage.test.ts` checks this with a property test over
 * random sites and crafted requests.
 */

import { resolveSiteIdForHostname } from './site-routing.js';

/** Fallback for hosts that map to no site, as in hooks.server.ts. */
export const DEFAULT_SITE_ID = 'default-site';

declare const resolvedBrand: unique symbol;

/** A site id that came out of hostname resolution, not out of client input. */
export interface ResolvedSite {
  readonly siteId: string;
  readonly [resolvedBrand]: true;
}

export interface StorageTarget {
  /** Shared-D1 scope: the value every query binds as `site_id`. */
  readonly siteId: string;
  /** Name of the site's future TenantStore Durable Object. */
  readonly doName: string;
}

/**
 * Wrap a site id the request hook has already resolved from the hostname (or,
 * in dev only, from the dev-subdomain cookie). Never call this with a value
 * taken from a header, param, cookie or body in production code.
 */
export function asResolvedSite(siteId: string): ResolvedSite {
  if (typeof siteId !== 'string' || siteId.length === 0) {
    throw new Error('A resolved site needs a non-empty site id');
  }
  return { siteId } as ResolvedSite;
}

/**
 * Resolve the site for a request from its URL hostname alone. The Request is
 * accepted whole on purpose, so callers cannot "help" by passing a site id,
 * and so the property test can throw crafted headers at it.
 */
export async function resolveSiteForRequest(
  db: D1Database,
  kv: KVNamespace | undefined,
  request: Request,
  platformSitesDomain?: string
): Promise<ResolvedSite> {
  const hostname = new URL(request.url).hostname;
  const siteId = await resolveSiteIdForHostname(db, kv, hostname, platformSitesDomain);
  return asResolvedSite(siteId ?? DEFAULT_SITE_ID);
}

/** The storage a resolved site may touch. Injective: distinct sites, distinct targets. */
export function storageTargetFor(site: ResolvedSite): StorageTarget {
  return { siteId: site.siteId, doName: `site:${site.siteId}` };
}

/**
 * The storage target for the current request, from `locals.siteId` — which
 * only the request hook writes, after hostname resolution.
 */
export function storageForLocals(locals: Pick<App.Locals, 'siteId'>): StorageTarget {
  return storageTargetFor(asResolvedSite(locals.siteId));
}
