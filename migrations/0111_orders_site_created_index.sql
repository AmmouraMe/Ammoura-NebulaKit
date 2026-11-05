-- Migration 0111: composite index for the per-site order list.
--
-- getAllOrders / getOrdersByUser read `WHERE site_id = ? ORDER BY created_at
-- DESC LIMIT ?`; with only idx_orders_site_id that is a scan plus a sort of
-- every order the site has. This index serves both the filter and the order,
-- and the keyset cursor (`created_at < ?`). Additive; safe to apply anytime.
--
-- Rollback: DROP INDEX IF EXISTS idx_orders_site_created;

CREATE INDEX IF NOT EXISTS idx_orders_site_created ON orders(site_id, created_at DESC);
