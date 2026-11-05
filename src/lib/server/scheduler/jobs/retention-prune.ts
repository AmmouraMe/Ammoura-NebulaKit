/**
 * Daily retention sweep: expired sessions, old activity logs and
 * notifications, upload rate-limit events, and the scheduler's own run
 * history (which used to be pruned on every 10-minute tick).
 *
 * See `$lib/server/db/retention.ts` for the rules and the bounded deletes.
 */

import { runRetention } from '$lib/server/db/retention';
import { pruneRunHistory } from '../runner';
import type { JobContext, JobDetail, ScheduledJob } from '../types';

export const RETENTION_PRUNE_JOB: ScheduledJob = {
  name: 'retention-prune',
  description: 'Delete expired sessions, old logs/notifications and old job run history',
  // Daily, off the hour, in the quiet part of the US night.
  cron: '17 8 * * *',
  timeoutMs: 25_000,
  lockMs: 120_000,

  async run({ db, now, signal }: JobContext): Promise<JobDetail> {
    const { deleted, errors } = await runRetention(db, now, { signal });
    const runHistory = await pruneRunHistory(db, now);
    if (Object.keys(errors).length > 0) {
      // Recorded as a failure so it shows in the job history, after the other
      // rules have still done their work.
      throw new Error(`Retention rules failed: ${JSON.stringify(errors)}`);
    }
    return { deleted, runHistory };
  }
};
