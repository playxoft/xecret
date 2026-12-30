import type { Metadata } from 'next';
import { Suspense } from 'react';

import { NotesScreen } from '@/components/notes/notes-screen';

export const metadata: Metadata = { title: 'Shared notes' };

/**
 * An organisation's shared Secret Notes: pages encrypted to the members each is
 * shared with. `notes` is a reserved slug, so no project can take this address.
 */
export default async function OrgNotesPage({ params }: PageProps<'/app/[orgId]/notes'>) {
  const { orgId } = await params;
  return (
    <Suspense>
      <NotesScreen key={orgId} target={{ kind: 'org', orgId }} heading="Shared notes" />
    </Suspense>
  );
}
