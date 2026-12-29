import type { Metadata } from 'next';
import { Suspense } from 'react';

import { NotesScreen } from '@/components/notes/notes-screen';

export const metadata: Metadata = { title: 'My notes' };

/**
 * The person's own Secret Notes. Beside the account area rather than inside an
 * organisation: the notebook belongs to the person and follows them across
 * every organisation they are in. The open page is `?page=<id>`, read in the
 * screen — hence the boundary, which `useSearchParams` needs.
 */
export default function NotesPage() {
  return (
    <Suspense>
      <NotesScreen target={{ kind: 'personal' }} heading="My notes" />
    </Suspense>
  );
}
