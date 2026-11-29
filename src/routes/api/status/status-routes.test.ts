import { describe, expect, it } from 'vitest';
import { GET as ping } from './ping/+server';
import { GET as feed } from './+server';
import { createSqliteD1 } from '../../../../tests/helpers/sqlite-d1';

describe('status routes', () => {
  it('answers the outside probe without touching the database', async () => {
    const response = await (ping as () => Response)();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('serves the feed, and answers 503 rather than an all-clear when it cannot read', async () => {
    const db = createSqliteD1(['0111_status_page.sql']);
    const ok = await feed({ platform: { env: { DB: db } } } as never);
    expect(ok.status).toBe(200);
    const none = await feed({ platform: { env: {} } } as never);
    expect(none.status).toBe(503);
  });
});
