# Scale Architecture

How Ammoura scales from today's one shared D1 to many large tenants without
changing the site boundary. Adapted from the platform-wide plan written on
2026-11-05 (dirac `docs/scale-architecture.md`, evidence in
`docs/cf-resource-audit.md`). Cloudflare limits below are the published
Workers Paid figures as of 2026; re-check them before building on one.

## The decision (option A, shared platform)

The 2026-10-03 decision stands: one platform, every tenant table scoped by
`site_id`, export as the way out. At the time of the audit the production DB
was 2.8 MB and about 14k queries/day, so there is a lot of headroom. Scaling
is about where the rows for a `site_id` live, not about moving the boundary.

The limits that set the shape:

- **D1**: 10 GB per database (hard), single-threaded per database (~1,000
  qps at 1 ms/query, far less with writes or scans), 2 MB per row, and
  bindings are static, so a Worker cannot route to thousands of D1s.
- **Durable Objects (SQLite)**: 10 GB each, unlimited count, routed by
  `idFromName(name)`, strongly consistent, ~1,000 simple req/s per object.
- **KV**: 1 write/s per key, eventually consistent (~60 s). Config and
  caches only; never counters, locks or limits.
- **R2**: free egress; stream bodies, never buffer large ones.
- **Workers**: 128 MB memory per isolate.

So the partition unit, once a site outgrows rows in the shared DB, is a
**SQLite-backed Durable Object per site** (`TenantStore`, named
`site:<siteId>`), not a D1 per site.

## Target shape

- **Control plane (shared D1, small, hot)**: sites, domains → site, users and
  auth, billing, plan limits, per-site schema version. Later read-replicated
  through the D1 Sessions API with a bookmark cookie.
- **Data plane**
  - Phase 1 (now): same shared D1, every row scoped by `site_id`.
  - Phase 2: heavy append-only tables (events, logs, analytics, revisions)
    move out first, to Workers Analytics Engine or the per-site DO.
  - Phase 3: a `TenantStore` DO per site holds that site's catalog, orders
    and content; the shared D1 keeps only the control plane.
  - Escape hatch: Postgres via Hyperdrive only for cross-tenant analytics or
    a tenant that truly needs more than 10 GB relational.
- **Coordination DOs**: rate limiters, locks/inventory holds, coupon caps,
  realtime rooms with hibernating WebSockets.
- **Blobs**: R2 only, streamed, keys `<siteId>/...`.
- **Heavy work**: Queues with a DLQ (AI generation, image processing, email,
  fulfillment fan-out); the request path only enqueues.
- **Caching**: per-isolate memo (seconds) → `caches.default` (minutes) → KV
  (rarely written config) → D1.
- **Retention**: every append-only table gets a bounded prune job from the
  day it is created.

## Tenant routing and isolation

The invariant: **a request resolved to site A can only ever reach storage
named for A.**

- `src/hooks.server.ts` resolves hostname → site id
  (`resolveSiteIdForHostname`) and writes `locals.siteId`. Nothing else does.
- `src/lib/server/tenant-storage.ts` is the single routing helper.
  `storageForLocals(locals)` / `storageTargetFor(site)` return
  `{ siteId, doName }`: the shared-D1 scope today and the future
  `TENANT_STORE.idFromName(doName)` in phase 3. `resolveSiteForRequest`
  takes the whole `Request` and reads only its URL hostname.
- `src/lib/server/tenant-storage.test.ts` is a fast-check property test over
  random site worlds and crafted requests (B's id in `?siteId=`/`?site_id=`,
  `X-Site-Id`, `X-Forwarded-Host`, `X-Original-Host`, cookies, B's slug in the
  path): A's request always yields A's target, never B's. An unknown host
  falls back to `default-site`, never to a crafted one, and `storageTargetFor`
  is injective. A mutation that trusts `X-Site-Id` is caught with a minimal
  counterexample. (A Lean model is optional here and not written yet.)

Migrations across many DOs (phase 3): schema version stored in each DO,
pending migrations run in `blockConcurrencyWhile` on first fetch after a
deploy, additive only, and new code reads both shapes until every site
reports the new version. The shared D1 keeps wrangler migrations;
`npm run check:migrations` and `migrations-integrity.test.ts` fail on any new
duplicate number (0011/0013/0023/0024/0104 are grandfathered, never
renumbered).

## What breaks first

At 20 page loads per user per day and the pre-phase-1 code shape:

- **10k users** (~25 req/s peak): unpruned sessions/logs grow the DB toward
  1 GB within months; fine on throughput.
- **100k users** (~250 req/s peak): 3–4 D1 reads per request in the hook was
  ~1,000 qps on one database, at the ceiling. Phase 1's memo removes most of
  it. The 10 GB cap becomes reachable from logs and revisions alone.
- **1M users**: any shared-table write path on one D1 is impossible;
  per-site partitioning (phase 3) is required.

## Phase 1 — what branch `scale-phase1` did

1. **Orders priced on the server.** `POST /api/orders` stored the client's
   prices and totals. It has no caller in the app (the cart uses
   `/api/checkout/session`), but it is public, so it is kept for
   compatibility and now runs `repriceCheckout`; client
   `subtotal`/`tax`/`total` are ignored and an unpriceable cart is a 400.
2. **Retention.** A daily `retention-prune` job (`17 8 * * *`, see
   [SCHEDULED_JOBS.md](SCHEDULED_JOBS.md)) runs bounded, rowid-batched
   deletes (`src/lib/server/db/retention.ts`) for expired user, account and AI
   sessions, activity logs older than 90 days, expired and old read
   notifications, upload events older than 7 days, and scheduler run history
   older than 30 days (previously pruned on every 10-minute tick).
3. **Per-isolate memo** of hostname → site and of site settings (60 s,
   `IsolateCache`). Settings select only `setting_key, setting_value`. Saves
   and route purges clear the memo in the saving isolate.
4. **Tenant routing helper + property test** (above).
5. **Bounded lists.** `getAllOrders`, `getOrdersByUser`, `getMediaLibrary`
   and `getAllPages` take `{ limit, before }` (keyset cursor), with generous
   defaults (1000 / 1000 / 2000 / 1000, max 5000) so callers are unchanged.
   Migration `0111` adds `idx_orders_site_created ON orders(site_id,
created_at DESC)`. The media-library DELETE fetches its row by id.
6. **Streamed uploads.** Media and design uploads pass `file.stream()`
   through a `FixedLengthStream` to R2 instead of `arrayBuffer()`. With no
   `MEDIA_BUCKET` they return 503 instead of writing a base64 `data:` URL into
   a D1 row.
7. **Migration hygiene** was already enforced on `main`
   (`HISTORICAL_DUPLICATES` in `scripts/check-migrations.js`); verified that a
   new duplicate fails both the test and the check.

## Later phases

- **Phase 1 leftovers**: admin order list does `getOrderItems` per order
  (N+1); add real pagination UI on top of the new cursors; `SELECT *` on the
  list queries; `SITE_ROUTES` KV is still unbound; a RateLimiter DO for the
  design-upload limit and login throttles; `DEV_LOGIN="true"` on dev-staging;
  wire `/api/orders` callers (if any appear) to the hook's tenant helper.
- **Phase 2** (DB past 1 GB or 100 qps sustained): D1 read replication via
  `withSession`; page views and event logs to Analytics Engine with daily
  rollups in D1; AI, image, email and fulfillment fan-out on Queues with a
  DLQ; Cache API or an R2 custom domain in front of public media.
- **Phase 3** (one site past ~1 GB, or ~500 qps on the shared DB):
  `TenantStore` DO per site behind `storageTargetFor(...).doName`. Dual-write,
  backfill, switch reads per site behind a flag, then stop shared-table
  writes. A site's exit is its DO export plus its R2 prefix.
