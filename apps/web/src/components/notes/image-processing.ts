'use client';

/**
 * A picture, made fit to keep: shrunk to the size the editor shows it at, and
 * re-encoded from its pixels alone.
 *
 * ── Why re-encode at all ──
 * A photograph straight off a phone carries EXIF: the GPS position it was taken
 * at, the phone's make and serial-adjacent identifiers, the time to the second.
 * A photo of a backup-code sheet taken at the kitchen table is, in its
 * metadata, the address of the house the codes are kept in. Drawing the
 * decoded pixels onto a canvas and encoding the canvas keeps the picture and
 * drops every byte of that — there is no metadata on a canvas to copy.
 *
 * ── Why shrink ──
 * A 12-megapixel photo is 4 MB of storage the person pays for and shows at the
 * width of a page column. 2560 pixels on the long side is sharp on any screen
 * and a fraction of the size.
 */

/** The longest side a stored picture keeps. */
export const MAX_IMAGE_DIMENSION = 2560;

export interface PreparedImage {
  bytes: Uint8Array<ArrayBuffer>;
  mime: string;
  width: number;
  height: number;
}

export class UnreadableImageError extends Error {
  constructor() {
    super('That picture could not be read. Try a JPEG, PNG or WebP.');
    this.name = 'UnreadableImageError';
  }
}

/** Whether a file is offered as a picture at all. */
export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') && file.type !== 'image/svg+xml';
}

export async function prepareImage(file: File): Promise<PreparedImage> {
  let bitmap: ImageBitmap;
  try {
    // `from-image` applies the EXIF orientation before the metadata is lost,
    // so a portrait photo stays portrait.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new UnreadableImageError();
  }

  try {
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new UnreadableImageError();
    context.drawImage(bitmap, 0, 0, width, height);

    // WebP where the browser can encode it; Safari before 16 cannot, and
    // answers a PNG for an unsupported type, so the answer's type is checked.
    const encoded =
      (await toBlob(canvas, 'image/webp', 0.86)) ?? (await toBlob(canvas, 'image/jpeg', 0.88));
    if (!encoded) throw new UnreadableImageError();
    return {
      bytes: new Uint8Array(await encoded.arrayBuffer()),
      mime: encoded.type || 'image/jpeg',
      width,
      height,
    };
  } finally {
    bitmap.close();
  }
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => resolve(blob !== null && blob.type === type ? blob : null),
      type,
      quality,
    );
  });
}

/** `1.2 MB`, `340 KB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
