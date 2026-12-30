import type { Metadata } from 'next';

import { ShareViewer } from '@/components/notes/share-viewer';

/**
 * A one-time link's landing page. Never indexed, never previewed with content:
 * the title is generic, and everything that opens the note happens in the
 * browser, after a click, with the key from the link's fragment.
 */
export const metadata: Metadata = {
  title: 'A private note',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function SharePage({ params }: PageProps<'/share/[shareId]'>) {
  const { shareId } = await params;
  return <ShareViewer shareId={shareId} />;
}
