/**
 * What a decrypted file may be shown or opened as.
 *
 * A file's type comes from the page body, which any editor of a shared page
 * writes — so it is a claim, never a fact. A `blob:` URL carries this page's
 * origin, so a file opened from one as `text/html` or `image/svg+xml` would run
 * its scripts *as xecret*, with the viewer's session and within reach of their
 * vault. Only types a browser renders without running anything are ever given
 * to a Blob: raster images, and PDF, whose viewer is sandboxed away from the
 * page. Everything else becomes `application/octet-stream`, which a browser
 * only ever downloads.
 */

export const RASTER_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const PREVIEWABLE: ReadonlySet<string> = new Set([...RASTER_IMAGE_TYPES, 'application/pdf']);

/** The type a decrypted file's Blob is given: its own when inert, octet-stream otherwise. */
export function safeBlobType(mime: string): string {
  return PREVIEWABLE.has(mime) ? mime : 'application/octet-stream';
}

/** Whether a file can be opened in a new tab rather than only downloaded. */
export function canPreview(mime: string): boolean {
  return PREVIEWABLE.has(mime);
}

/** A Blob of decrypted bytes that a browser will never run. */
export function inertBlob(bytes: Uint8Array, mime: string): Blob {
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: safeBlobType(mime) });
}
