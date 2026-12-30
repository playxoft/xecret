'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import type { Bytes } from '@xecret/core/crypto/client';
import {
  Alert,
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  useToast,
} from '@/components/ui';
import * as notesApi from './notes-api';
import { notesError } from './notes-errors';
import { sealPageFor } from './notes-crypto';
import type { GrantWire, NotePageRole, PageWire, ShareCandidate } from './types';

/**
 * Who an organisation page is shared with.
 *
 * Sharing seals the page key, here in the browser, to each member's public key:
 * the server is told only that it happened and stores a box it cannot open. A
 * member whose vault was reset shows as "needs the key again", and one click
 * seals it to their new vault. Removing somebody marks the page due a new key,
 * which the next person to open it gives it, so nothing written afterwards is
 * readable with the key they had.
 */

const ROLE_LABEL: Record<NotePageRole, string> = {
  manager: 'Can manage',
  editor: 'Can edit',
  viewer: 'Can view',
};

export interface ShareMembersDialogProps {
  orgId: string;
  page: PageWire;
  pageKey: Bytes;
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function ShareMembersDialog({
  orgId,
  page,
  pageKey,
  canManage,
  onClose,
  onChanged,
}: ShareMembersDialogProps) {
  const { toast } = useToast();
  const [grants, setGrants] = useState<GrantWire[] | null>(null);
  const [candidates, setCandidates] = useState<ShareCandidate[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState('');
  const [role, setRole] = useState<NotePageRole>('editor');
  const [busy, setBusy] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);
  const load = useCallback(() => setAttempt((value) => value + 1), []);

  // Read on open and after every change; state is written only in the callbacks.
  useEffect(() => {
    let cancelled = false;
    notesApi
      .listGrants(orgId, page.id)
      .then((answer) => {
        if (cancelled) return;
        setGrants(answer.grants);
        setCandidates(answer.candidates);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, page.id, attempt]);

  const shared = useMemo(() => new Set(grants?.map((grant) => grant.userId)), [grants]);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return candidates
      .filter((candidate) => !shared.has(candidate.userId))
      .filter(
        (candidate) =>
          needle === '' ||
          candidate.email.toLowerCase().includes(needle) ||
          (candidate.displayName ?? '').toLowerCase().includes(needle),
      )
      .slice(0, 8);
  }, [candidates, shared, query]);

  async function run(id: string, action: () => Promise<unknown>, done: string): Promise<void> {
    setBusy(id);
    setError(null);
    try {
      await action();
      toast({ title: done });
      load();
      onChanged();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
    }
  }

  async function seal(member: { userId: string; publicKey: string }, grantRole: NotePageRole) {
    const sealedKey = await sealPageFor(page.id, page.keyVersion, pageKey, member);
    await notesApi.writeGrants(orgId, page.id, [
      {
        userId: member.userId,
        role: grantRole,
        keyVersion: page.keyVersion,
        sealedKey,
        sealedTo: member.publicKey,
      },
    ]);
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Share with members</DialogTitle>
          <DialogDescription>
            The page is encrypted to each person you share it with. Nobody else in the organisation
            — and nobody at xecret — can read it.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {error !== null ? <Alert tone="danger">{notesError(error)}</Alert> : null}
          {page.rekeyDue ? (
            <Alert tone="warning">
              Someone lost access to this page. It gets a new key the next time someone who can edit
              it opens it — sharing waits until then.
            </Alert>
          ) : null}

          {canManage && !page.rekeyDue ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                <Input
                  placeholder="Find a member by name or email"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  aria-label="Find a member"
                />
                <Select value={role} onValueChange={(value) => setRole(value as NotePageRole)}>
                  <SelectTrigger className="w-36" aria-label="Role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['viewer', 'editor', 'manager'] as const).map((option) => (
                      <SelectItem key={option} value={option}>
                        {ROLE_LABEL[option]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {query.trim() !== '' || matches.length > 0 ? (
                <ul className="border-line divide-line divide-y rounded-md border">
                  {matches.length === 0 ? (
                    <li className="text-fg-muted px-3 py-2 text-sm">Nobody else matches.</li>
                  ) : (
                    matches.map((candidate) => (
                      <li
                        key={candidate.userId}
                        className="flex items-center justify-between gap-3 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="text-fg truncate text-sm">
                            {candidate.displayName ?? candidate.email}
                          </div>
                          {candidate.displayName ? (
                            <div className="text-fg-subtle truncate text-xs">{candidate.email}</div>
                          ) : null}
                        </div>
                        {candidate.publicKey === null ? (
                          <span className="text-fg-subtle text-xs">Has not set up a vault yet</span>
                        ) : (
                          <Button
                            size="sm"
                            loading={busy === candidate.userId}
                            onClick={() =>
                              void run(
                                candidate.userId,
                                () =>
                                  seal(
                                    { userId: candidate.userId, publicKey: candidate.publicKey! },
                                    role,
                                  ),
                                `Shared with ${candidate.displayName ?? candidate.email}`,
                              )
                            }
                          >
                            Share
                          </Button>
                        )}
                      </li>
                    ))
                  )}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div>
            <h3 className="text-fg-muted mb-2 text-xs font-medium tracking-wide uppercase">
              People with access
            </h3>
            {grants === null ? (
              <Spinner label="Loading" />
            ) : (
              <ul className="space-y-1">
                {grants.map((grant) => (
                  <li key={grant.userId} className="flex items-center justify-between gap-3 py-1.5">
                    <div className="min-w-0">
                      <div className="text-fg truncate text-sm">
                        {grant.displayName ?? grant.email}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-fg-subtle truncate text-xs">{grant.email}</span>
                        {!grant.current ? <Badge tone="warning">Needs the key again</Badge> : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {canManage && !grant.current && grant.publicKey !== null && !page.rekeyDue ? (
                        <Button
                          size="sm"
                          loading={busy === `reseal:${grant.userId}`}
                          onClick={() =>
                            void run(
                              `reseal:${grant.userId}`,
                              () =>
                                seal(
                                  { userId: grant.userId, publicKey: grant.publicKey! },
                                  grant.role,
                                ),
                              'Shared again',
                            )
                          }
                        >
                          Share again
                        </Button>
                      ) : null}
                      {canManage ? (
                        <Select
                          value={grant.role}
                          onValueChange={(value) =>
                            void run(
                              `role:${grant.userId}`,
                              () =>
                                notesApi.setGrantRole(
                                  orgId,
                                  page.id,
                                  grant.userId,
                                  value as NotePageRole,
                                ),
                              'Role changed',
                            )
                          }
                        >
                          <SelectTrigger
                            className="h-8 w-32 text-xs"
                            aria-label={`Role for ${grant.email}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(['viewer', 'editor', 'manager'] as const).map((option) => (
                              <SelectItem key={option} value={option}>
                                {ROLE_LABEL[option]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <span className="text-fg-muted text-xs">{ROLE_LABEL[grant.role]}</span>
                      )}
                      {canManage ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busy === `remove:${grant.userId}`}
                          onClick={() =>
                            void run(
                              `remove:${grant.userId}`,
                              () => notesApi.removeGrant(orgId, page.id, grant.userId),
                              'Access removed',
                            )
                          }
                        >
                          Remove
                        </Button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
