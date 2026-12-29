'use client';

import { useEffect, useState } from 'react';

import { errorMessage } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Switch,
  useToast,
} from '@/components/ui';
import { exportNotebook, saveBlob } from './export';
import { MODE_COPY, ModeChooser } from './mode-chooser';
import * as notesApi from './notes-api';
import { forgetAllKeys } from './notes-crypto';
import { switchToPrivate, switchToRecoverable } from './notebook-modes';
import type { Notebook } from './use-notebook';
import type { RecoveryMode, ShareLinkWire } from './types';

/**
 * A notebook's settings: how it is protected (switchable at any time), taking
 * everything out, the privacy blur, the one-time links made from it, and — for
 * a personal notebook — starting again.
 */

export interface NotesSettingsDialogProps {
  notebook: Notebook;
  privacyBlur: boolean;
  onPrivacyBlurChange: (on: boolean) => void;
  onClose: () => void;
}

export function NotesSettingsDialog({
  notebook,
  privacyBlur,
  onPrivacyBlurChange,
  onClose,
}: NotesSettingsDialogProps) {
  const { toast } = useToast();
  const personal = notebook.target.kind === 'personal';
  const currentMode: RecoveryMode | null = personal
    ? (notebook.notebook?.recoveryMode ?? null)
    : (notebook.settings?.recoveryMode ?? null);
  const [mode, setMode] = useState<RecoveryMode | null>(currentMode);
  const [allowLinks, setAllowLinks] = useState(notebook.settings?.allowShareLinks ?? true);
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmPrivate, setConfirmPrivate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [links, setLinks] = useState<ShareLinkWire[] | null>(null);
  const canChangeMode = personal || notebook.canManageSettings;

  useEffect(() => {
    if (!personal) return;
    notesApi
      .listShareLinks()
      .then((answer) => setLinks(answer.links))
      .catch(() => setLinks([]));
  }, [personal]);

  async function applyMode(): Promise<void> {
    if (mode === null || notebook.vault === null) return;
    setWorking(true);
    setError(null);
    try {
      if (personal) {
        if (!notebook.notebook) return;
        if (mode === 'recoverable') await switchToRecoverable(notebook.vault, notebook.notebook);
        else
          await switchToPrivate(notebook.vault, notebook.notebook, (done, total) =>
            setProgress({ done, total }),
          );
      } else {
        await notesApi.saveOrgSettings((notebook.target as { orgId: string }).orgId, {
          recoveryMode: mode,
          allowShareLinks: allowLinks,
        });
      }
      toast({
        title:
          mode === 'recoverable'
            ? 'Your notes are now recoverable'
            : personal
              ? 'Your notes are now fully private, with new keys'
              : 'This organisation’s notes are now fully private',
        variant: 'success',
      });
      await notebook.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setWorking(false);
      setProgress(null);
    }
  }

  async function runExport(): Promise<void> {
    if (notebook.vault === null) return;
    setWorking(true);
    setError(null);
    try {
      const blob = await exportNotebook({
        vault: notebook.vault,
        target: notebook.target,
        pages: notebook.pages,
        notebook: notebook.notebook,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      saveBlob(blob, `secret-notes-${new Date().toISOString().slice(0, 10)}.zip`);
    } catch (cause) {
      setError(cause);
    } finally {
      setWorking(false);
      setProgress(null);
    }
  }

  const modeChanged =
    mode !== currentMode ||
    (!personal && allowLinks !== (notebook.settings?.allowShareLinks ?? true));

  return (
    <Dialog open onOpenChange={(open) => (open || working ? undefined : onClose())}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{personal ? 'Notes settings' : 'Shared notes settings'}</DialogTitle>
          <DialogDescription>
            {personal
              ? 'How your notes are protected, and how to take them with you.'
              : 'How this organisation’s shared pages are protected.'}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-6">
          {error !== null ? (
            <Alert tone="danger">
              {error instanceof Error ? error.message : errorMessage(error)}
            </Alert>
          ) : null}

          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-fg text-sm font-semibold">Protection</h3>
              {currentMode ? (
                <Badge tone={currentMode === 'private' ? 'accent' : 'success'}>
                  {MODE_COPY[currentMode].title}
                </Badge>
              ) : null}
            </div>
            {canChangeMode ? (
              <>
                <ModeChooser
                  value={mode}
                  onChange={setMode}
                  scope={personal ? 'personal' : 'org'}
                  disabled={working}
                />
                {!personal ? (
                  <label className="border-line flex items-center justify-between gap-3 rounded-md border px-3 py-2.5">
                    <span>
                      <span className="text-fg block text-sm font-medium">
                        Allow one-time links
                      </span>
                      <span className="text-fg-muted block text-xs">
                        Members can send a copy of a shared page to someone outside the
                        organisation.
                      </span>
                    </span>
                    <Switch
                      checked={allowLinks}
                      onCheckedChange={setAllowLinks}
                      disabled={working}
                    />
                  </label>
                ) : null}
                {progress ? (
                  <p className="text-fg-muted text-sm">
                    Re-encrypting your pages with new keys… {progress.done} of {progress.total}
                  </p>
                ) : null}
                <div className="flex justify-end">
                  <Button
                    variant="primary"
                    disabled={!modeChanged || mode === null}
                    loading={working && progress === null}
                    onClick={() =>
                      mode === 'private' && currentMode === 'recoverable'
                        ? setConfirmPrivate(true)
                        : void applyMode()
                    }
                  >
                    Save
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-fg-muted text-sm">Only an owner or admin can change this.</p>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-fg text-sm font-semibold">Privacy on this device</h3>
            <label className="border-line flex items-center justify-between gap-3 rounded-md border px-3 py-2.5">
              <span>
                <span className="text-fg block text-sm font-medium">
                  Blur notes when I switch away
                </span>
                <span className="text-fg-muted block text-xs">
                  Handy when sharing your screen: pages blur whenever this window is not in front.
                </span>
              </span>
              <Switch checked={privacyBlur} onCheckedChange={onPrivacyBlurChange} />
            </label>
          </section>

          <section className="space-y-2">
            <h3 className="text-fg text-sm font-semibold">Take your notes with you</h3>
            <p className="text-fg-muted text-sm">
              Download every page as a readable .zip — Markdown pages, with their pictures and files
              beside them. The file is <strong>not encrypted</strong>: anyone who gets it can read
              it.
            </p>
            <Button
              onClick={() => void runExport()}
              disabled={working || notebook.pages.length === 0}
            >
              {progress && !confirmPrivate
                ? `Exporting… ${progress.done} of ${progress.total}`
                : 'Export all pages'}
            </Button>
          </section>

          {personal && links && links.length > 0 ? (
            <section className="space-y-2">
              <h3 className="text-fg text-sm font-semibold">One-time links you made</h3>
              <ul className="space-y-1.5 text-sm">
                {links.slice(0, 20).map((link) => (
                  <li key={link.id} className="flex items-center justify-between gap-3">
                    <span className="text-fg-muted">
                      {link.state === 'active'
                        ? `Waiting to be opened · expires ${formatRelativeTime(link.expiresAt)}`
                        : link.state === 'opened'
                          ? `Opened ${link.lastViewedAt ? formatRelativeTime(link.lastViewedAt) : ''}`
                          : link.state === 'expired'
                            ? 'Expired'
                            : 'Revoked'}
                    </span>
                    {link.state === 'active' ? (
                      <Button
                        size="sm"
                        variant="danger-outline"
                        onClick={async () => {
                          await notesApi.revokeShareLink(link.id).catch(setError);
                          const answer = await notesApi.listShareLinks();
                          setLinks(answer.links);
                        }}
                      >
                        Revoke
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {personal ? (
            <section className="border-danger-line space-y-2 rounded-md border p-3">
              <h3 className="text-danger-text text-sm font-semibold">Start again</h3>
              <p className="text-fg-muted text-sm">
                Deletes every page in your notebook, the Trash included, and its key. This cannot be
                undone.
              </p>
              <Button
                variant="danger-outline"
                onClick={() => setConfirmDelete(true)}
                disabled={working}
              >
                Delete all my notes
              </Button>
            </section>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose} disabled={working}>
            Close
          </Button>
        </DialogFooter>

        <ConfirmDialog
          open={confirmPrivate}
          onOpenChange={setConfirmPrivate}
          title="Make your notes fully private?"
          confirmVariant="primary"
          confirmLabel="Make private"
          description={
            <>
              xecret deletes its copy of your key right away, and every page is re-encrypted with a
              new key on this device. Page history is cleared, because it was kept under the old
              keys. From now on, if you forget your passphrase and lose every recovery code, your
              notes cannot be recovered by anyone.
            </>
          }
          onConfirm={async () => {
            setConfirmPrivate(false);
            await applyMode();
          }}
        />
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title="Delete all your notes?"
          confirmLabel="Delete everything"
          strength="production"
          confirmPhrase={notesApi.NOTEBOOK_DELETE_CONFIRMATION}
          description="Every page, picture and file in your notebook is deleted for good, with the key that opens them."
          onConfirm={async () => {
            await notesApi.deleteNotebook();
            forgetAllKeys();
            setConfirmDelete(false);
            onClose();
            await notebook.reload();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
