/**
 * Streamed uploads to R2.
 *
 * `file.arrayBuffer()` copies a whole upload (up to 50 MB) into the isolate's
 * 128 MB heap before R2 sees a byte. Streaming hands R2 the file's own stream
 * instead. R2 needs to know a stream's length up front, so in the Workers
 * runtime the stream goes through a FixedLengthStream of `file.size`; where
 * that global does not exist (Node tests) the raw stream is passed.
 */

/** R2 refuses to store a stream it cannot size; give it one it can. */
export function r2BodyFor(file: Blob): ReadableStream {
  const Fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream })
    .FixedLengthStream;
  if (!Fixed) {
    return file.stream();
  }
  const sized = new Fixed(file.size);
  // Not awaited: R2 consumes the readable side while this fills it.
  void file.stream().pipeTo(sized.writable);
  return sized.readable;
}

export async function putFileToR2(
  bucket: R2Bucket,
  key: string,
  file: Blob,
  contentType: string
): Promise<void> {
  await bucket.put(key, r2BodyFor(file), { httpMetadata: { contentType } });
}

/**
 * The message for an upload with no MEDIA_BUCKET bound. Uploads used to fall
 * back to a base64 `data:` URL stored in D1, which puts megabytes into one
 * row (D1's limit is 2 MB) and into every revision that copies it. Without a
 * bucket the upload is refused instead.
 */
export const NO_MEDIA_BUCKET_MESSAGE = 'Media storage is not configured';
