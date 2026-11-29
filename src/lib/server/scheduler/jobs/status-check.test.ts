import { describe, it, expect } from 'vitest';
import { STATUS_CHECK_JOB, probeWebsite } from './status-check';
import { createSqliteD1 } from '../../../../../tests/helpers/sqlite-d1';

const reply = (status: number) => (async () => new Response('ok', { status })) as typeof fetch;

describe('probeWebsite', () => {
  it('reports no outside view without a base URL or with a bad one', async () => {
    expect(await probeWebsite(undefined)).toBeNull();
    expect(await probeWebsite('not a url')).toBeNull();
  });

  it('fetches the ping route on the origin and reports what came back', async () => {
    let seen = '';
    const fetcher = (async (url: string) => {
      seen = url;
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const probe = await probeWebsite('https://ammoura.me/some/path', undefined, fetcher);
    expect(seen).toBe('https://ammoura.me/api/status/ping');
    expect(probe).toMatchObject({ ok: true, httpStatus: 200 });
  });

  it('reports an error status or a thrown fetch as a failed observation', async () => {
    expect(await probeWebsite('https://x.test', undefined, reply(503))).toMatchObject({
      ok: false,
      httpStatus: 503
    });
    const boom = (async () => {
      throw new Error('network');
    }) as unknown as typeof fetch;
    expect(await probeWebsite('https://x.test', undefined, boom)).toEqual({
      ok: false,
      ms: null,
      httpStatus: null
    });
  });
});

describe('the status check job', () => {
  it('runs every minute and records one round per component', async () => {
    expect(STATUS_CHECK_JOB.cron).toBe('* * * * *');
    const db = createSqliteD1(['0111_status_page.sql']);
    const detail = await STATUS_CHECK_JOB.run({
      db,
      env: {} as App.Platform['env'],
      now: 1_700_000_000,
      signal: new AbortController().signal
    });
    expect(detail.probed).toBe(false);
    expect(Object.keys(detail.components as object).sort()).toEqual(['database', 'website']);
    const row = await db
      .prepare('SELECT status FROM status_components WHERE id = ?')
      .bind('website')
      .first();
    expect(row).toBeTruthy();
  });
});
