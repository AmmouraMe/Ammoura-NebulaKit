import { json, type Handle, type HandleServerError } from '@sveltejs/kit';
import { getDB, getAccountBySessionToken, getUserBySessionToken } from '$lib/server/db';
import { ACCOUNT_SESSION_COOKIE } from '$lib/server/db/account-sessions';
import { USER_SESSION_COOKIE } from '$lib/server/db/user-sessions';
import {
  getSiteSettingsMap,
  readComingSoon,
  readLanguageSettings,
  readRegionalPricing
} from '$lib/server/db/site-settings';
import { DEFAULT_REGIONAL_PRICING } from '$lib/utils/regionalPricing';
import { COMING_SOON_SLUG, decideGate, GATED_HEADERS, GATED_STATUS } from '$lib/server/coming-soon';
import { resolveSiteIdForHostname } from '$lib/server/site-routing';
import { getPlatformSitesDomain } from '$lib/server/sites-service';
import { resolveLocale, isSupportedLocale, LOCALE_COOKIE, DEFAULT_LOCALE } from '$lib/i18n';
import { dev } from '$app/environment';
import { createLogger, reportError, resolveLogLevel } from '$lib/server/observability';
import { requestLocation, shouldBlockRequest } from '$lib/server/restricted-regions';
import { RESTRICTED_REGION_MESSAGE } from '$lib/data/restrictedRegions';

/**
 * SvelteKit hooks for multi-tenant site handling and authentication
 */

/** Dev-only cookie that pins the origin to one tenant site (see below). */
const DEV_SITE_COOKIE = 'dev_site';

/** Everything under these is the owner's, read or write. */
const OWNER_ONLY_PREFIXES = ['/api/admin/', '/api/ai-chat/'];

/** Exact paths only the owner may call. */
const OWNER_ONLY_PATHS = ['/api/media/upload', '/api/ai-chat'];

/**
 * Catalog and page-builder APIs. Reads stay public because the storefront
 * renders from them; writes are the owner's alone. Before this, anyone could
 * `DELETE /api/products` or `POST /api/pages` against any tenant with no
 * session at all — only `/api/admin/*` was ever guarded, and these live
 * outside that prefix.
 */
const OWNER_ONLY_WRITE_PREFIXES = [
  '/api/products',
  '/api/pages',
  '/api/page-components',
  '/api/components',
  '/api/layouts',
  '/api/orders/',
  // DELETE removed the site's media (DB row and R2 object) for anyone.
  '/api/media-library'
];

/**
 * Shoppers are anonymous by nature, so these stay open on every method.
 * `design-upload` does its own validation and rate limiting; `POST /api/orders`
 * is how a customer places an order in the first place.
 */
const PUBLIC_WRITE_PATTERNS = [/^\/api\/products\/[^/]+\/design-upload$/, /^\/api\/orders$/];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** An absent method is treated as a write, so the guard fails closed. */
export function isOwnerOnlyRequest(pathname: string, method: string | undefined): boolean {
  if (OWNER_ONLY_PATHS.includes(pathname)) {
    return true;
  }
  if (OWNER_ONLY_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return true;
  }
  if (method && READ_METHODS.has(method)) {
    return false;
  }
  if (PUBLIC_WRITE_PATTERNS.some((pattern) => pattern.test(pathname))) {
    return false;
  }
  return OWNER_ONLY_WRITE_PREFIXES.some(
    (prefix) =>
      pathname === prefix || pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
  );
}

/**
 * One id per request, echoed on the response as `x-request-id`. Every log line
 * from this request carries it, so a report of "it broke at 14:02" can be
 * turned into the exact request that broke (issue #75).
 *
 * An inbound `x-request-id` is honoured so a trace survives a hop, but it is
 * length-capped and stripped of anything but url-safe characters — it ends up
 * in log lines, and a caller does not get to inject into those.
 */
export function resolveRequestId(inbound: string | null | undefined): string {
  const cleaned = (inbound ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || crypto.randomUUID();
}

export const handle: Handle = async ({ event, resolve }) => {
  const startedAt = Date.now();
  event.locals.requestId = resolveRequestId(event.request?.headers?.get('x-request-id'));
  event.locals.log = createLogger({
    level: resolveLogLevel(event.platform?.env?.LOG_LEVEL, dev),
    context: {
      requestId: event.locals.requestId,
      route: event.url.pathname,
      method: event.request?.method,
      release: __APP_VERSION__,
      environment: dev ? 'development' : 'production'
    }
  });

  // No accounts or orders from places under US sanctions. 451 is the status
  // for exactly this: refused for a legal reason. The body carries `error`
  // because that is the field the signup and checkout pages show.
  // In dev, Wrangler fills `platform.cf` with the developer's own location; a
  // `cf-ipcountry` header sent by hand wins there, so any country can be tried.
  const headers = event.request?.headers;
  const location = requestLocation(
    dev && headers?.has('cf-ipcountry') ? undefined : event.platform?.cf,
    headers
  );
  event.locals.country = location.country;
  event.locals.regionalPricing = DEFAULT_REGIONAL_PRICING;
  if (shouldBlockRequest(location, event.url.pathname, event.request?.method)) {
    event.locals.log.warn('restricted region refused', {
      country: location.country,
      region: location.region
    });
    return json(
      { success: false, error: RESTRICTED_REGION_MESSAGE, message: RESTRICTED_REGION_MESSAGE },
      { status: 451 }
    );
  }

  // Get the hostname from the request
  const hostname = event.url.hostname;

  // Resolve the site from the hostname via site_domains (KV-cached when a
  // SITE_ROUTES namespace is bound), falling back to the legacy sites.domain
  // column. Unknown hosts still fall back to 'default-site' until the strict
  // 404 cutover (tenancy plan §2.3 / §6).
  let siteId = 'default-site';

  // DEV-ONLY: tenant-site simulation.
  // In production, tenant sites live at NAME.<PLATFORM_SITES_DOMAIN>. In dev
  // (localhost or the dev tunnel) that wildcard DNS doesn't exist, so
  // /subdomain/NAME sets a cookie and redirects to /; every request on the
  // origin then serves that site — root-relative links, cart and checkout all
  // work. Visit /subdomain with no name to return to the default site.
  // (A URL rewrite via event.url.pathname doesn't work: SvelteKit matches
  // routes on the original URL, so the old prefix approach 404'd.)
  let devSubdomainResolved = false;
  if (dev) {
    const subdomainMatch = event.url.pathname.match(/^\/subdomain(?:\/([^/]+))?(\/.*)?$/);
    if (subdomainMatch) {
      const slug = subdomainMatch[1];
      const rest = subdomainMatch[2] || '/';
      const cookie = slug
        ? event.cookies.serialize(DEV_SITE_COOKIE, slug, {
            path: '/',
            httpOnly: true,
            sameSite: 'lax',
            secure: false,
            maxAge: 60 * 60 * 24
          })
        : event.cookies.serialize(DEV_SITE_COOKIE, '', { path: '/', maxAge: 0 });
      return new Response(null, {
        status: 302,
        headers: { location: slug ? rest : '/', 'set-cookie': cookie }
      });
    }

    const devSlug = event.cookies?.get(DEV_SITE_COOKIE);
    if (devSlug && event.platform?.env?.DB) {
      try {
        const db = getDB(event.platform);
        const row = await db
          .prepare('SELECT id FROM sites WHERE slug = ? LIMIT 1')
          .bind(devSlug)
          .first<{ id: string }>();
        if (row) {
          siteId = row.id;
          devSubdomainResolved = true;
        }
      } catch {
        // ignore — fallback to hostname resolution below
      }
    }
  }

  if (!devSubdomainResolved) {
    try {
      if (event.platform?.env?.DB) {
        const db = getDB(event.platform);
        const kv = event.platform.env.SITE_ROUTES as KVNamespace | undefined;
        const resolved = await resolveSiteIdForHostname(
          db,
          kv,
          hostname,
          getPlatformSitesDomain(event.platform.env as Record<string, unknown>)
        );

        if (resolved) {
          siteId = resolved;
        }
      }
    } catch (error) {
      // Only log error in production; in dev, database might not be set up yet
      if (!dev) {
        console.error('Error loading site context:', error);
      }
      // Continue with default site on error
    }
  }

  // Set the site ID in locals for use in endpoints and pages
  event.locals.siteId = siteId;
  // Now that the tenant is known, every later line carries it.
  event.locals.log = event.locals.log.child({ siteId });

  // Locale resolution (i18n core): explicit cookie choice → Accept-Language →
  // site default → platform default. The site's language settings come from
  // site_settings; without a DB (early dev) everything falls back to 'en'.
  // Note: in dev the /subdomain simulation shares one locale cookie across
  // simulated tenants (single origin) — harmless.
  let languageSettings = { defaultLocale: DEFAULT_LOCALE, enabledLocales: [DEFAULT_LOCALE] };
  // The coming-soon gate (and regional pricing) is read from the SAME settings
  // row set as the locales.
  // One read, two answers: a second query per request for one boolean would be a
  // tax on every page view of every tenant, forever.
  let comingSoon = { enabled: false };
  if (event.platform?.env?.DB) {
    try {
      // Memoized per isolate (60 s); a settings save clears it in this isolate.
      const settingsMap = await getSiteSettingsMap(getDB(event.platform), siteId);
      languageSettings = readLanguageSettings(settingsMap);
      comingSoon = readComingSoon(settingsMap);
      event.locals.regionalPricing = readRegionalPricing(settingsMap);
    } catch {
      // Defaults above, and the gate stays DOWN. A settings read that fails must
      // not take a live storefront offline.
    }
  }
  const enabledLocales = languageSettings.enabledLocales.filter(isSupportedLocale);
  event.locals.i18n = {
    defaultLocale: languageSettings.defaultLocale,
    enabledLocales: enabledLocales.length ? enabledLocales : [DEFAULT_LOCALE]
  };
  event.locals.locale = resolveLocale({
    cookieLocale: event.cookies?.get(LOCALE_COOKIE),
    acceptLanguage: event.request?.headers?.get('accept-language') ?? null,
    siteDefault: languageSettings.defaultLocale,
    enabledLocales: event.locals.i18n.enabledLocales
  });

  // Resolve platform account from the server-side session (tenancy plan T1).
  // The cookie holds an opaque token; identity/role always comes from the DB.
  const accountToken = event.cookies?.get(ACCOUNT_SESSION_COOKIE);
  if (accountToken && event.platform?.env?.DB) {
    try {
      const db = getDB(event.platform);
      const result = await getAccountBySessionToken(db, accountToken);
      if (result) {
        event.locals.account = result.account;
      } else {
        event.cookies.delete(ACCOUNT_SESSION_COOKIE, { path: '/' });
      }
    } catch (error) {
      event.locals.log.warn('account session lookup failed', {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
  }

  // Resolve the site-scoped admin/staff user from their server-side session.
  // The cookie holds an opaque token; identity, role, permissions and status
  // always come from the `users` row (migration 0101). It previously held the
  // user record as plain JSON, which meant anyone could send
  // `user_session={"role":"platform_engineer"}` and be believed — httpOnly
  // stops a script READING a cookie, not a client SENDING one.
  const userToken = event.cookies?.get(USER_SESSION_COOKIE);
  if (userToken && event.platform?.env?.DB) {
    try {
      const db = getDB(event.platform);
      const resolved = await getUserBySessionToken(db, userToken);
      if (resolved && resolved.session.site_id !== siteId) {
        // A session belongs to the site it was created on. Without this check
        // an admin of tenant A could replay their own cookie against tenant
        // B's hostname and be treated as B's admin. The cookie is left alone:
        // it is still valid on its own site (and in dev every simulated
        // tenant shares one origin, so deleting it would sign the user out).
      } else if (resolved) {
        event.locals.currentUser = resolved.user;
        event.locals.isAdmin =
          resolved.user.role === 'admin' || resolved.user.role === 'platform_engineer';

        // Admin UI language preference: on admin/user surfaces the signed-in
        // user's own locale wins over the site's visitor resolution (it may be
        // any supported locale, not just the site's enabled ones).
        const path = event.url.pathname;
        if (
          resolved.user.locale &&
          isSupportedLocale(resolved.user.locale) &&
          (path.startsWith('/admin') || path.startsWith('/user'))
        ) {
          event.locals.locale = resolved.user.locale;
        }
      } else {
        event.cookies.delete(USER_SESSION_COOKIE, { path: '/' });
      }
    } catch (error) {
      event.locals.log.warn('user session lookup failed', {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
  }

  // Owner-only API surfaces. `/admin/*` pages already redirect anonymous
  // visitors, but the JSON APIs behind them answered anyone — `/api/admin/*`
  // returned 200, and `/api/media/upload` accepted 50MB from the public
  // internet. Guard them in one place rather than per route.
  if (!event.locals.isAdmin && isOwnerOnlyRequest(event.url.pathname, event.request?.method)) {
    return json({ message: 'Unauthorized' }, { status: 401 });
  }

  // Role rather than identity: enough to know an admin hit it, without
  // keeping the user (issue #75, Privacy).
  event.locals.log = event.locals.log.child({
    userRole: event.locals.currentUser?.role ?? (event.locals.account ? 'account' : 'anonymous')
  });

  // Every response this hook hands back carries the request id and gets logged,
  // including one the coming-soon gate returns itself. Logging only the
  // `resolve` path would go quiet exactly when a site is new and gated, which
  // is when someone is most likely to be asking whether it is up.
  const finish = (response: Response): Response => {
    response.headers.set('x-request-id', event.locals.requestId);

    // Static assets would bury everything else, and they are already in
    // Cloudflare's own request logs.
    if (!event.url.pathname.startsWith('/_app/')) {
      event.locals.log.info('request', {
        status: response.status,
        durationMs: Date.now() - startedAt
      });
    }

    return response;
  };

  // The coming-soon gate. Last, because it has to know whether this is the owner
  // — the person building the site always sees the site, never the holding page.
  //
  // The holding page is served IN PLACE rather than redirected to, so the URL a
  // visitor was given survives: when the gate comes down, their reload lands on
  // the page they were looking for. Route resolution happens before `handle`, so
  // the URL cannot simply be rewritten here; instead the holding page is fetched
  // as an internal sub-request, which routes and renders it through the ordinary
  // page pipeline. That is what keeps it a real builder page — editable, themed,
  // and able to use every component — rather than a hand-coded HTML string.
  //
  // The sub-request cannot recurse: COMING_SOON_SLUG is on the exemption list.
  const gate = decideGate({
    enabled: comingSoon.enabled,
    pathname: event.url.pathname,
    isAdmin: Boolean(event.locals.isAdmin),
    method: event.request?.method,
    isDataRequest: event.url.pathname.endsWith('__data.json')
  });

  if (gate.gated) {
    try {
      const holding = await event.fetch(COMING_SOON_SLUG);
      if (holding.ok) {
        const headers = new Headers(GATED_HEADERS);
        const contentType = holding.headers.get('content-type');
        if (contentType) headers.set('content-type', contentType);
        return finish(new Response(await holding.text(), { status: GATED_STATUS, headers }));
      }
    } catch (error) {
      if (!dev) {
        console.error('Coming-soon holding page failed to render:', error);
      }
    }
    // The holding page is missing or broken. Serving the real site is the wrong
    // answer here — the owner asked for it to be hidden — so say plainly that
    // there is nothing to see yet rather than leaking a half-built shop.
    return finish(
      new Response('This site is not published yet.', {
        status: GATED_STATUS,
        headers: { ...GATED_HEADERS, 'content-type': 'text/plain; charset=utf-8' }
      })
    );
  }

  const response = await resolve(event, {
    // app.html carries lang="%lang%"; emit the resolved locale
    transformPageChunk: ({ html }) => html.replace('%lang%', event.locals.locale)
  });

  return finish(response);
};

/**
 * Anything that escapes a load function, endpoint or render. SvelteKit calls
 * this for unhandled server errors — it does not call it for `error(404)` and
 * other thrown HttpErrors, which are control flow rather than defects.
 *
 * The returned shape is what `+error.svelte` renders, so it carries the request
 * id: a visitor can quote it and it maps to the log line.
 */
export const handleError: HandleServerError = ({ error, event, status, message }) => {
  const logger =
    event?.locals?.log ??
    createLogger({ level: resolveLogLevel(event?.platform?.env?.LOG_LEVEL, dev) });

  reportError(
    error,
    { ...logger.context, status },
    {
      logger,
      webhookUrl: event?.platform?.env?.ERROR_WEBHOOK_URL as string | undefined,
      waitUntil: event?.platform?.context?.waitUntil?.bind(event.platform.context)
    }
  );

  return { message, requestId: event?.locals?.requestId };
};
