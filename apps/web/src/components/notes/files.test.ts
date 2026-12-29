import { describe, expect, it } from 'vitest';

import { ApiError } from '@/lib/api';
import { canPreview, inertBlob, safeBlobType } from './files';
import { notesError, refusalReason } from './notes-errors';

/**
 * A decrypted file's type is the page body's claim, written by any editor of a
 * shared page. A `blob:` URL carries xecret's origin, so a file opened from
 * one as HTML or SVG would run as xecret. Only inert types reach a Blob.
 */

describe('decrypted files', () => {
  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'application/pdf'])(
    'keeps %s, which a browser shows without running anything',
    (type) => {
      expect(safeBlobType(type)).toBe(type);
      expect(canPreview(type)).toBe(true);
    },
  );

  it.each([
    'text/html',
    'image/svg+xml',
    'application/xhtml+xml',
    'text/xml',
    'text/plain',
    'application/javascript',
    'TEXT/HTML',
    '',
  ])('turns %s into a download only', (type) => {
    expect(safeBlobType(type)).toBe('application/octet-stream');
    expect(canPreview(type)).toBe(false);
    expect(inertBlob(new Uint8Array([60, 115, 99, 114, 105, 112, 116, 62]), type).type).toBe(
      'application/octet-stream',
    );
  });
});

describe('notes errors', () => {
  const refusal = (message: string) =>
    new ApiError({ code: 'conflict', message, status: 409, requestId: null });

  it('never shows a person the machine-readable reason', () => {
    const cause = refusal('rekey_due: this page needs a new key before it can be changed.');
    expect(notesError(cause)).toBe('this page needs a new key before it can be changed.');
    expect(refusalReason(cause)).toBe('rekey_due');
  });

  it('shows a refusal without a reason as it is', () => {
    const cause = refusal('This page was changed somewhere else since you opened it.');
    expect(notesError(cause)).toBe('This page was changed somewhere else since you opened it.');
    expect(refusalReason(cause)).toBeNull();
  });

  it('shows an error raised in this browser in its own words', () => {
    expect(notesError(new Error('That picture is larger than 10 MB, even shrunk.'))).toBe(
      'That picture is larger than 10 MB, even shrunk.',
    );
  });
});
