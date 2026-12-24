'use client';

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { errorMessage } from '@/lib/api';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
} from '@/components/ui';
import { serverReadableNotice } from './environment-grid-model';
import type { WriteSubject } from './environment-grid-model';

/**
 * The beat before a write from the side-by-side editor that lands somewhere it
 * should not land unannounced: production, or an environment on server-side
 * encryption.
 *
 * Production is named with its badge, as every production write in the
 * product is. A server-encrypted environment is named with what that means,
 * in the words its own page's banner uses, and the write waits for a checkbox
 * saying the person understands the server will be able to read the value: a
 * dialog whose button sits under the pointer is cleared without reading, and
 * this is the one fact here that cannot be taken back once it is sent.
 *
 * Rejecting `onConfirm` keeps the dialog open with the reason inside it, as
 * `ConfirmDialog` does, so a refusal is read where the person is looking.
 */
export function WriteConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  production,
  serverReadable,
  confirmLabel,
  onConfirm,
  subject = 'value',
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  /** Whether production is among the environments written. */
  production: boolean;
  /** The server-encrypted environments written, by name. Empty for none. */
  serverReadable: readonly string[];
  confirmLabel: string;
  onConfirm: () => Promise<void> | void;
  /** What is being written, for the disclosure's wording: a value, or a note. */
  subject?: WriteSubject;
  children?: ReactNode;
}) {
  const checkboxId = useId();
  const [understood, setUnderstood] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every opening starts unticked, so one environment's confirmation is never
  // carried into a write to another. Reset during render, as `ConfirmDialog`
  // does, so the dialog is never painted holding the last answer.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setUnderstood(false);
      setError(null);
      setSubmitting(false);
    }
  }

  const needsUnderstanding = serverReadable.length > 0;
  const ready = !needsUnderstanding || understood;

  async function confirm() {
    if (!ready || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (cause) {
      setError(errorMessage(cause));
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <DialogContent onPointerDownOutside={(event) => event.preventDefault()} className="max-w-md">
        <DialogHeader>
          {production ? (
            <Badge tone="production" className="mb-1 self-start">
              Production
            </Badge>
          ) : null}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {needsUnderstanding || children || error ? (
          <DialogBody className="flex flex-col gap-4">
            {children}
            {needsUnderstanding ? (
              <Alert tone="warning" title="The server can read what is written here">
                <p>{serverReadableNotice(serverReadable, subject)}</p>
                <div className="mt-3 flex items-start gap-2">
                  <Checkbox
                    id={checkboxId}
                    checked={understood}
                    onCheckedChange={(checked) => setUnderstood(checked === true)}
                    disabled={submitting}
                  />
                  <Label htmlFor={checkboxId} className="text-sm leading-5 font-normal">
                    I understand that xecret&apos;s servers will be able to read the {subject}{' '}
                    written there.
                  </Label>
                </div>
              </Alert>
            ) : null}
            {error ? <Alert tone="danger">{error}</Alert> : null}
          </DialogBody>
        ) : null}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void confirm()}
            loading={submitting}
            disabled={!ready}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
