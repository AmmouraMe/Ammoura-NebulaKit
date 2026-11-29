/**
 * One round of the public status page's checks, every minute.
 *
 * Its absence is itself a signal: /status says "Status checks are delayed" when the newest
 * round is more than five minutes old, so a stopped scheduler never reads as an all-clear.
 */

import { recordStatus } from '$lib/server/status';
import type { WebsiteProbe } from '$lib/status/logic';
import type { JobContext, JobDetail, ScheduledJob } from '../types';

/** A website that has not answered by now is down for the status page. */
export const PROBE_TIMEOUT_MS = 8000;

/**
 * Fetch the ping route over the public address, like a visitor would, and describe what came
 * back. Never throws: a site that does not answer is a failed observation, which is the thing
 * worth reporting. Without `STATUS_PROBE_URL` there is no outside view this round and the
 * website counts as up because the check itself just ran inside it.
 */
export async function probeWebsite(
  baseUrl: string | undefined,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<WebsiteProbe | null> {
  if (!baseUrl) return null;
  let target: string;
  try {
    target = `${new URL(baseUrl).origin}/api/status/ping`;
  } catch {
    return null;
  }
  const started = Date.now();
  try {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const response = await fetcher(target, {
      headers: { 'user-agent': 'Ammoura status probe' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    await response.text().catch(() => '');
    return { ok: response.ok, ms: Date.now() - started, httpStatus: response.status };
  } catch {
    return { ok: false, ms: null, httpStatus: null };
  }
}

export const STATUS_CHECK_JOB: ScheduledJob = {
  name: 'status-check',
  description: 'Check the website and database for the public status page',
  cron: '* * * * *',
  // The probe waits up to 8s; the check itself is a few queries.
  timeoutMs: 20_000,
  // Longer than the timeout, short enough that a killed run frees the job within a minute or two.
  lockMs: 90_000,

  async run({ db, env, now, signal }: JobContext): Promise<JobDetail> {
    const website = await probeWebsite(env.STATUS_PROBE_URL, signal);
    const result = await recordStatus(db, { website }, new Date(now * 1000));
    return {
      probed: website !== null,
      components: Object.fromEntries(
        Object.entries(result.components).map(([id, c]) => [id, c.status])
      )
    };
  }
};
