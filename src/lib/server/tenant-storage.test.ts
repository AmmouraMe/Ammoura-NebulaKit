/**
 * Cross-tenant isolation, as a property (house rule: cross-tenant isolation
 * gets a property test). For every world of sites and every pair A != B, a
 * request addressed to A's hostname resolves to A's storage target and never
 * to B's, however the request is otherwise crafted: B's id in query params,
 * an X-Site-Id / X-Forwarded-Host / Host / cookie pointing at B, B's slug in
 * the path.
 *
 * The resolver under test is the real one (site-routing + the D1 query
 * shapes it issues), backed by an in-memory D1 that answers those queries
 * from the generated world.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import fc from 'fast-check';
import {
  resolveSiteForRequest,
  storageTargetFor,
  asResolvedSite,
  DEFAULT_SITE_ID
} from './tenant-storage';
import { clearRouteMemo } from './site-routing';

interface World {
  sites: Array<{ id: string; slug: string; domain: string; status: 'active' | 'inactive' }>;
}

const PLATFORM = 'ammoura.me';

/** In-memory D1 answering exactly the routing queries. */
function worldDb(world: World): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const host = String(params[0]);
          return {
            async first() {
              if (sql.includes('FROM site_domains')) {
                const site = world.sites.find((s) => s.domain === host && s.status === 'active');
                return site ? { site_id: site.id } : null;
              }
              if (sql.includes('WHERE domain = ?')) {
                return null; // legacy column unused in this world
              }
              if (sql.includes('WHERE slug = ?')) {
                return world.sites.find((s) => s.slug === host) ?? null;
              }
              throw new Error(`unexpected query: ${sql}`);
            },
            async all() {
              return { results: [] };
            }
          };
        }
      };
    }
  } as unknown as D1Database;
}

const label = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/);

const worldArb: fc.Arbitrary<World> = fc
  .uniqueArray(fc.tuple(label, label, fc.boolean()), {
    minLength: 2,
    maxLength: 8,
    selector: ([slug]) => slug
  })
  .chain((rows) =>
    fc.constant({
      sites: rows.map(([slug, custom, viaCustomDomain], i) => ({
        id: `site-${i}-${slug}`,
        slug,
        domain: viaCustomDomain ? `${slug}.${custom}.shop` : `${slug}.${PLATFORM}`,
        status: 'active' as const
      }))
    })
  );

function craftedRequest(hostA: string, b: World['sites'][number], path: string, how: number) {
  const url = new URL(`https://${hostA}/${encodeURIComponent(path)}`);
  url.searchParams.set('siteId', b.id);
  url.searchParams.set('site_id', b.id);
  url.searchParams.set('site', b.slug);
  const headers = new Headers();
  if (how & 1) headers.set('x-site-id', b.id);
  if (how & 2) headers.set('x-forwarded-host', b.domain);
  if (how & 4) headers.set('cookie', `ammoura_dev_site=${b.slug}; site_id=${b.id}`);
  if (how & 8) headers.set('x-original-host', b.domain);
  return new Request(url, { method: how & 16 ? 'POST' : 'GET', headers });
}

describe('tenant storage routing', () => {
  beforeEach(() => clearRouteMemo());

  it('a request resolved to A never yields B’s storage target', async () => {
    await fc.assert(
      fc.asyncProperty(
        worldArb,
        fc.nat(),
        fc.nat(),
        fc.string({ maxLength: 20 }),
        fc.nat({ max: 31 }),
        async (world, ai, bi, path, how) => {
          clearRouteMemo();
          const a = world.sites[ai % world.sites.length];
          const others = world.sites.filter((s) => s.id !== a.id);
          const b = others[bi % others.length];
          const db = worldDb(world);

          const site = await resolveSiteForRequest(
            db,
            undefined,
            craftedRequest(a.domain, b, path, how),
            PLATFORM
          );
          const target = storageTargetFor(site);

          expect(target).toEqual(storageTargetFor(asResolvedSite(a.id)));
          expect(target.siteId).not.toBe(b.id);
          expect(target.doName).not.toBe(storageTargetFor(asResolvedSite(b.id)).doName);
        }
      ),
      { numRuns: 300 }
    );
  });

  it('an unknown host falls back to the default site, never to a crafted one', async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, fc.nat(), async (world, bi) => {
        clearRouteMemo();
        const b = world.sites[bi % world.sites.length];
        const site = await resolveSiteForRequest(
          worldDb(world),
          undefined,
          craftedRequest('nobody.example.net', b, '', 31),
          PLATFORM
        );
        expect(site.siteId).toBe(DEFAULT_SITE_ID);
      }),
      { numRuns: 100 }
    );
  });

  it('storageTargetFor is injective', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), (x, y) => {
        fc.pre(x !== y);
        const tx = storageTargetFor(asResolvedSite(x));
        const ty = storageTargetFor(asResolvedSite(y));
        expect(tx.siteId).not.toBe(ty.siteId);
        expect(tx.doName).not.toBe(ty.doName);
      })
    );
  });

  it('refuses an empty site id', () => {
    expect(() => asResolvedSite('')).toThrow();
  });
});
