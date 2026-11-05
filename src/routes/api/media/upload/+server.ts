import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDB, createMediaLibraryItem } from '$lib/server/db';
import { putFileToR2, NO_MEDIA_BUCKET_MESSAGE } from '$lib/server/r2-upload';

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
const ALLOWED_VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];

/**
 * POST upload media file to R2 and create library entry
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
  if (!platform?.env?.DB) {
    throw error(503, 'Database not available');
  }

  try {
    const db = getDB(platform);
    const siteId = locals.siteId || 'default-site';
    const formData = await request.formData();
    const file = formData.get('file') as File;

    if (!file) {
      throw error(400, 'No file provided');
    }

    // Validate file size
    if (file.size > MAX_FILE_SIZE) {
      throw error(400, `File size exceeds ${MAX_FILE_SIZE / 1024 / 1024}MB limit`);
    }

    // Determine media type
    const isImage = ALLOWED_IMAGE_TYPES.includes(file.type);
    const isVideo = ALLOWED_VIDEO_TYPES.includes(file.type);

    if (!isImage && !isVideo) {
      throw error(
        400,
        'Invalid file type. Allowed types: JPEG, PNG, WebP, GIF, MP4, WebM, QuickTime'
      );
    }

    const mediaType = isImage ? 'image' : 'video';

    // No bucket, no upload: the old base64-into-D1 fallback put whole files
    // into one row. Local dev binds a local R2 bucket through wrangler.
    if (!platform?.env?.MEDIA_BUCKET) {
      throw error(503, NO_MEDIA_BUCKET_MESSAGE);
    }

    const timestamp = Date.now();
    const randomString = Math.random().toString(36).substring(2, 15);
    const extension = file.name.split('.').pop() || '';
    const filename = `${siteId}/${mediaType}s/${timestamp}-${randomString}.${extension}`;

    // Streamed, not buffered (see r2-upload.ts).
    await putFileToR2(platform.env.MEDIA_BUCKET, filename, file, file.type);
    const url = `/api/media/${filename}`;

    // Get image dimensions if it's an image
    let width: number | undefined;
    let height: number | undefined;

    if (isImage) {
      // For simplicity, we'll extract dimensions on the client side
      // In production, you might use a library like sharp for server-side processing
      const dimensionsData = formData.get('dimensions');
      if (dimensionsData) {
        const dimensions = JSON.parse(dimensionsData as string);
        width = dimensions.width;
        height = dimensions.height;
      }
    }

    // Create media library entry
    const mediaItem = await createMediaLibraryItem(db, siteId, {
      type: mediaType,
      url,
      filename: file.name,
      size: file.size,
      mimeType: file.type,
      width,
      height
    });

    return json(
      {
        id: mediaItem.id,
        type: mediaItem.type,
        url: mediaItem.url,
        filename: mediaItem.filename,
        size: mediaItem.size,
        mimeType: mediaItem.mime_type,
        width: mediaItem.width || undefined,
        height: mediaItem.height || undefined
      },
      { status: 201 }
    );
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err) {
      throw err;
    }
    console.error('Error uploading media:', err);
    throw error(500, 'Failed to upload media');
  }
};
