import { describe, it, expect, vi, afterEach } from 'vitest';
import { putFileToR2, r2BodyFor } from './r2-upload';
import { POST as mediaUpload } from '../../routes/api/media/upload/+server';
import type { RequestEvent } from '@sveltejs/kit';

afterEach(() => {
  delete (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
});

describe('r2 upload streaming', () => {
  it('hands R2 a stream, never an ArrayBuffer', async () => {
    const put = vi.fn().mockResolvedValue(undefined);
    const file = new File(['hello'], 'a.png', { type: 'image/png' });
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer');

    await putFileToR2({ put } as unknown as R2Bucket, 'k', file, 'image/png');

    expect(put.mock.calls[0][1]).toBeInstanceOf(ReadableStream);
    expect(put.mock.calls[0][2]).toEqual({ httpMetadata: { contentType: 'image/png' } });
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('sizes the stream with FixedLengthStream where the runtime has it', async () => {
    const lengths: number[] = [];
    (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = class extends (
      TransformStream
    ) {
      constructor(length: number) {
        super();
        lengths.push(length);
      }
    };
    const body = r2BodyFor(new Blob(['12345']));
    expect(lengths).toEqual([5]);
    expect(await new Response(body).text()).toBe('12345');
  });
});

describe('POST /api/media/upload without a bucket', () => {
  it('refuses with 503 instead of storing base64 in D1', async () => {
    const form = new FormData();
    form.set('file', new File(['x'], 'a.png', { type: 'image/png' }));
    const prepare = vi.fn();
    const event = {
      request: new Request('http://localhost/api/media/upload', { method: 'POST', body: form }),
      platform: { env: { DB: { prepare } } },
      locals: { siteId: 's1' }
    } as unknown as RequestEvent;

    await expect(mediaUpload(event as never)).rejects.toMatchObject({ status: 503 });
    expect(prepare).not.toHaveBeenCalled();
  });
});
