/**
 * Hostname → site resolution for multi-tenant routing (tenancy plan §2.3).
 *
 * Lookup order: per-isolate memo (60 s) → KV cache (when a SITE_ROUTES namespace is bound) → site_domains
 * → legacy sites.domain column → platform-subdomain slug. Cache entries are
 * short-lived and explicitly purged whenever a domain changes, so DNS-level
 * changes propagate quickly.
 */

import { getActiveSiteIdForHostname, normalizeHostname } from './db/site-domains.js';
import { getSiteByDomain, getSiteBySlug } from './db/sites.js';
import { IsolateCache, ISOLATE_MEMO_TTL_MS } from './isolate-cache.js';

export const ROUTE_CACHE_TTL_SECONDS = 300;
const NEGATIVE_RESULT = '__none__';

function cacheKey(hostname: string): string {
  return `host:${hostname}`;
}

/**
 * Per-isolate memo of hostname -> site id (null = no site). Sits in front of
 * KV and D1, so a warm isolate resolves a tenant with no I/O at all. Entries
 * live ISOLATE_MEMO_TTL_MS; `purgeRouteCache` drops them in this isolate.
 */
const routeMemo = new IsolateCache<{ platformSitesDomain: string; siteId: string | null }>(
  ISOLATE_MEMO_TTL_MS
);

/** Test hook: forget every memoized route. */
export function clearRouteMemo(): void {
  routeMemo.clear();
}

export async function resolveSiteIdForHostname(
  db: D1Database,
  kv: KVNamespace | undefined,
  rawHostname: string,
  platformSitesDomain?: string
): Promise<string | null> {
  const hostname = normalizeHostname(rawHostname);
  if (!hostname) {
    return null;
  }

  const domain = platformSitesDomain ?? '';
  const memoized = routeMemo.get(hostname);
  if (memoized && memoized.platformSitesDomain === domain) {
    return memoized.siteId;
  }
  const siteId = await resolveUncached(db, kv, hostname, platformSitesDomain);
  routeMemo.set(hostname, { platformSitesDomain: domain, siteId });
  return siteId;
}

async function resolveUncached(
  db: D1Database,
  kv: KVNamespace | undefined,
  hostname: string,
  platformSitesDomain?: string
): Promise<string | null> {
  if (kv) {
    const cached = await kv.get(cacheKey(hostname));
    if (cached === NEGATIVE_RESULT) {
      return null;
    }
    if (cached) {
      return cached;
    }
  }

  let siteId = await getActiveSiteIdForHostname(db, hostname);

  if (!siteId) {
    // Legacy path: sites created before site_domains existed
    const site = await getSiteByDomain(db, hostname);
    if (site && site.status === 'active') {
      siteId = site.id;
    }
  }

  if (!siteId && platformSitesDomain) {
    // Platform-subdomain path: resolve <slug>.<platformSitesDomain> by slug.
    // Keeps subdomains working when the stored hostname was minted under a
    // different platform domain (e.g. dev DBs seeded before the .dev.vars
    // localhost override existed).
    const suffix = `.${normalizeHostname(platformSitesDomain)}`;
    if (hostname.endsWith(suffix)) {
      const slug = hostname.slice(0, -suffix.length);
      if (slug && !slug.includes('.')) {
        const site = await getSiteBySlug(db, slug);
        if (site && site.status === 'active') {
          siteId = site.id;
        }
      }
    }
  }

  if (kv) {
    await kv.put(cacheKey(hostname), siteId || NEGATIVE_RESULT, {
      expirationTtl: ROUTE_CACHE_TTL_SECONDS
    });
  }

  return siteId;
}

/**
 * Purge a hostname from the route cache. Call whenever a site_domains row
 * changes status, is added, or is removed.
 */
export async function purgeRouteCache(
  kv: KVNamespace | undefined,
  hostname: string
): Promise<void> {
  const normalized = normalizeHostname(hostname);
  routeMemo.delete(normalized);
  if (kv) {
    await kv.delete(cacheKey(normalized));
  }
}
