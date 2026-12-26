/**
 * Retention: bounded deletes for every append-only or expiring table.
 *
 * Each of these tables already had a prune function (`deleteExpiredUserSessions`,
 * `deleteOldActivityLogs`, ...) but nothing called them, so they grew without
 * limit. The daily `retention-prune` job (scheduler/jobs/retention-prune.ts)
 * runs every rule below.
 *
 * Deletes are bounded: `DELETE ... WHERE rowid IN (SELECT rowid ... LIMIT n)`,
 * repeated up to `maxBatches` times. One giant DELETE on a backlogged table
 * would hold D1's single writer for seconds and could exceed the request's CPU
 * budget; small batches let other writes interleave, and whatever is left over
 * is taken by the next day's run.
 *
 * Table names and WHERE clauses are constants in this file, never caller input.
 */

import { getCurrentTimestamp } from './connection.js';

export const RETENTION_BATCH_SIZE = 500;
export const RETENTION_MAX_BATCHES = 20;

export interface BatchOptions {
  batchSize?: number;
  maxBatches?: number;
}

/**
 * Delete rows matching `where` in batches. Returns the number deleted.
 * `table` and `where` must be trusted constants.
 */
export async function deleteInBatches(
  db: D1Database,
  table: string,
  where: string,
  params: unknown[],
  { batchSize = RETENTION_BATCH_SIZE, maxBatches = RETENTION_MAX_BATCHES }: BatchOptions = {}
): Promise<number> {
  const sql = `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ?)`;
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const result = await db
      .prepare(sql)
      .bind(...params, batchSize)
      .run();
    const changes = result.meta?.changes || 0;
    total += changes;
    if (changes < batchSize) break;
  }
  return total;
}

export const ACTIVITY_LOG_RETENTION_DAYS = 90;
export const READ_NOTIFICATION_RETENTION_DAYS = 90;
/** Upload events only feed a 1-hour rate-limit window; a week is ample. */
export const UPLOAD_EVENT_RETENTION_DAYS = 7;

const DAY = 86_400;

export interface RetentionRule {
  name: string;
  /** Rules marked per-site run once per site id, so the (site_id, ...) index is used. */
  perSite: boolean;
  table: string;
  where: string;
  params(now: number, siteId?: string): unknown[];
}

export const RETENTION_RULES: readonly RetentionRule[] = [
  {
    name: 'user_sessions.expired',
    perSite: false,
    table: 'user_sessions',
    where: 'expires_at <= ?',
    params: (now) => [now]
  },
  {
    name: 'account_sessions.expired',
    perSite: false,
    table: 'account_sessions',
    where: 'expires_at <= ?',
    params: (now) => [now]
  },
  {
    name: 'ai_sessions.expired',
    perSite: false,
    table: 'ai_sessions',
    where: 'expires_at IS NOT NULL AND expires_at < ?',
    params: (now) => [now]
  },
  {
    name: 'activity_logs.old',
    perSite: true,
    table: 'activity_logs',
    where: 'site_id = ? AND created_at < ?',
    params: (now, siteId) => [siteId, now - ACTIVITY_LOG_RETENTION_DAYS * DAY]
  },
  {
    name: 'notifications.expired',
    perSite: true,
    table: 'notifications',
    where: 'site_id = ? AND expires_at IS NOT NULL AND expires_at < ?',
    params: (now, siteId) => [siteId, now]
  },
  {
    name: 'notifications.read_old',
    perSite: true,
    table: 'notifications',
    where: 'site_id = ? AND is_read = 1 AND read_at < ?',
    params: (now, siteId) => [siteId, now - READ_NOTIFICATION_RETENTION_DAYS * DAY]
  },
  {
    name: 'customer_upload_events.old',
    perSite: true,
    table: 'customer_upload_events',
    where: 'site_id = ? AND created_at < ?',
    params: (now, siteId) => [siteId, now - UPLOAD_EVENT_RETENTION_DAYS * DAY]
  }
];

/**
 * Run every retention rule. A failing rule is logged and reported, never
 * thrown, so one missing table (an old local DB) cannot stop the rest.
 */
export async function runRetention(
  db: D1Database,
  now: number = getCurrentTimestamp(),
  options: BatchOptions & { signal?: AbortSignal } = {}
): Promise<{ deleted: Record<string, number>; errors: Record<string, string> }> {
  const deleted: Record<string, number> = {};
  const errors: Record<string, string> = {};

  const sites = await db.prepare('SELECT id FROM sites').all<{ id: string }>();
  const siteIds = (sites.results ?? []).map((row) => row.id);

  for (const rule of RETENTION_RULES) {
    if (options.signal?.aborted) break;
    try {
      let count = 0;
      if (rule.perSite) {
        for (const siteId of siteIds) {
          if (options.signal?.aborted) break;
          count += await deleteInBatches(
            db,
            rule.table,
            rule.where,
            rule.params(now, siteId),
            options
          );
        }
      } else {
        count = await deleteInBatches(db, rule.table, rule.where, rule.params(now), options);
      }
      deleted[rule.name] = count;
    } catch (error) {
      console.error(`Retention rule ${rule.name} failed:`, error);
      errors[rule.name] = error instanceof Error ? error.message : String(error);
    }
  }

  return { deleted, errors };
}
