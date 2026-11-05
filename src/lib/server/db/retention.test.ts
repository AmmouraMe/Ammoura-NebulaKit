import { describe, it, expect } from 'vitest';
import { deleteInBatches, runRetention, RETENTION_RULES } from './retention';

/** A D1 double: records statements; each DELETE returns the next queued change count. */
function mockDb(changes: number[] = [], sites: string[] = ['s1', 's2'], failOn?: string) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async run() {
              calls.push({ sql, params });
              if (failOn && sql.includes(failOn)) throw new Error('no such table');
              return { meta: { changes: changes.shift() ?? 0 } };
            },
            async all() {
              return { results: sites.map((id) => ({ id })) };
            }
          };
        },
        async all() {
          return { results: sites.map((id) => ({ id })) };
        }
      };
    }
  };
  return { db: db as unknown as D1Database, calls };
}

describe('deleteInBatches', () => {
  it('uses a bounded rowid subquery and stops on a short batch', async () => {
    const { db, calls } = mockDb([10, 10, 3]);
    const n = await deleteInBatches(db, 't', 'x < ?', [5], { batchSize: 10, maxBatches: 5 });
    expect(n).toBe(23);
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toBe(
      'DELETE FROM t WHERE rowid IN (SELECT rowid FROM t WHERE x < ? LIMIT ?)'
    );
    expect(calls[0].params).toEqual([5, 10]);
  });

  it('never exceeds maxBatches', async () => {
    const { db, calls } = mockDb([10, 10, 10, 10]);
    expect(await deleteInBatches(db, 't', '1', [], { batchSize: 10, maxBatches: 2 })).toBe(20);
    expect(calls).toHaveLength(2);
  });
});

describe('runRetention', () => {
  it('runs global rules once and per-site rules once per site, scoped by site_id', async () => {
    const { db, calls } = mockDb([], ['a', 'b']);
    const { deleted, errors } = await runRetention(db, 1_000_000);
    expect(errors).toEqual({});
    expect(Object.keys(deleted).sort()).toEqual(RETENTION_RULES.map((r) => r.name).sort());
    const perSite = RETENTION_RULES.filter((r) => r.perSite).length;
    const global = RETENTION_RULES.length - perSite;
    expect(calls).toHaveLength(global + perSite * 2);
    for (const call of calls.filter((c) => c.sql.includes('site_id = ?'))) {
      expect(['a', 'b']).toContain(call.params[0]);
    }
  });

  it('keeps going when one rule fails and reports it', async () => {
    const { db } = mockDb([], ['a'], 'customer_upload_events');
    const { deleted, errors } = await runRetention(db, 1_000_000);
    expect(errors['customer_upload_events.old']).toContain('no such table');
    expect(deleted['user_sessions.expired']).toBe(0);
  });
});
