'use client';

import { useState } from 'react';

import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { pluralize } from '@/lib/format';
import {
  Alert,
  Badge,
  Button,
  CheckIcon,
  CloseIcon,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from '@/components/ui';
import { allSucceeded, bulkSucceeded, renameRunnable } from './across-environments';
import type { AcrossOutcome, AcrossProblems, BulkOutcome } from './across-environments';
import { bulkDeletePhrase } from './environment-stack-model';

/**
 * The dialogs of the stacked view's acts that reach more than one environment,
 * or reach one environment from a row of several. Each lists every environment
 * it reaches before anything happens, asks for production's name typed where
 * a delete reaches production, and stays open on anything that did not
 * succeed, listing each environment's outcome, so a partial result is read
 * rather than dismissed.
 */

/** An environment as these dialogs name it. */
export interface DialogEnvironment {
  slug: string;
  name: string;
  isProduction: boolean;
}

/** "Development", "Development and Staging", "Development, Staging and QA". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Deleting a key from one environment, from its line. Production asks for the name. */
export function DeleteFromOneDialog({
  name,
  environment,
  onOpenChange,
  onConfirm,
}: {
  name: string;
  environment: DialogEnvironment;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const title = `Delete ${name} from ${environment.name}?`;
  const description = `Only ${environment.name} loses it. Anything reading it there keeps working until its next deploy, so a mistake here surfaces late. Its versions stay in the database, and the name can be used again.`;

  if (environment.isProduction) {
    return (
      <ConfirmDialog
        strength="production"
        confirmPhrase={name}
        open
        onOpenChange={onOpenChange}
        title={title}
        description={description}
        confirmLabel={`Delete from ${environment.name}`}
        onConfirm={onConfirm}
      />
    );
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      confirmLabel={`Delete from ${environment.name}`}
      onConfirm={onConfirm}
    />
  );
}

/**
 * Renaming a key, or deleting it, in every environment on screen that holds it.
 *
 * A rename is refused as a whole while any environment that holds the key has
 * a problem with it (a locked key, a template, the name taken there, the
 * naming rule on that side of the production line), with each reason beside
 * its environment, as a create is refused: renaming the rest and reporting
 * success would leave the key under two names across the project.
 * Environments read only as far as their first page are listed as ones that
 * may also hold the key and are not included, so nothing here reads as
 * covering every environment when it did not. Production in a delete asks for
 * the key's name to be typed, as deleting it from production alone does.
 */
export function AcrossDialog({
  mode,
  name,
  holders,
  uncertain,
  unread = [],
  problems: check,
  initialTo,
  onOpenChange,
  run,
}: {
  mode: 'rename' | 'delete';
  name: string;
  /**
   * For a rename, the new name it opens on: what was typed into the key's own
   * field in the table, so pressing Enter there lands here ready to confirm.
   * The key's current name otherwise.
   */
  initialTo?: string | undefined;
  /** Environments whose listing holds the key: the ones the act reaches. */
  holders: readonly DialogEnvironment[];
  /** Environments that may hold it past the page read, which the act does not reach. */
  uncertain: readonly DialogEnvironment[];
  /**
   * Environments on screen that could not be read here, which the act does
   * not reach either: named as left out. For a rename, one of them known to
   * hold the key carries a problem in `problems` and stops it.
   */
  unread?: readonly DialogEnvironment[] | undefined;
  /** For a rename, what each holder says about the new name. */
  problems: ((to: string) => AcrossProblems) | null;
  onOpenChange: (open: boolean) => void;
  run: (to: string) => Promise<AcrossOutcome[]>;
}) {
  const [to, setTo] = useState(initialTo ?? name);
  const [typed, setTyped] = useState('');
  const [running, setRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<readonly AcrossOutcome[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const problems = mode === 'rename' && check !== null ? check(to) : null;
  const refused = problems !== null && !renameRunnable(problems, holders.length);
  const holderProblems =
    problems === null
      ? 0
      : holders.filter((column) => problems.bySlug[column.slug] !== undefined).length;
  /** Environments left out because they could not be read, that a rename may not leave behind. */
  const blockingUnread =
    problems === null ? [] : unread.filter((column) => problems.bySlug[column.slug] !== undefined);
  const production = holders.some((column) => column.isProduction);
  const phraseOk = !production || mode !== 'delete' || typed === name;
  const canRun = outcomes === null && !running && holders.length > 0 && phraseOk && !refused;

  async function confirm() {
    if (!canRun) return;
    setRunning(true);
    setFailure(null);
    try {
      const result = await run(to);
      if (allSucceeded(result)) {
        onOpenChange(false);
        return;
      }
      setOutcomes(result);
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  const verb = mode === 'rename' ? 'Rename' : 'Delete';
  const title =
    mode === 'rename'
      ? `Rename ${name} in ${pluralize(holders.length, 'environment')}?`
      : `Delete ${name} from ${pluralize(holders.length, 'environment')}?`;
  const description =
    mode === 'rename'
      ? 'Each environment is renamed separately. The versions follow the key, but anything reading it by its old name stops finding it.'
      : 'Each environment is deleted from separately, and each is recorded in the audit log. Anything reading the key keeps working until its next deploy. The versions stay in the database.';

  return (
    <Dialog open onOpenChange={(next) => (running ? undefined : onOpenChange(next))}>
      <DialogContent className="max-w-lg" onPointerDownOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          {production ? (
            <Badge tone="production" className="mb-1 self-start">
              Production
            </Badge>
          ) : null}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {mode === 'rename' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rename-across">New name</Label>
              <Input
                id="rename-across"
                value={to}
                onChange={(event) => setTo(event.target.value)}
                disabled={running || outcomes !== null}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={problems?.name != null && to !== name ? true : undefined}
                autoFocus
              />
              {problems?.name != null && to !== name ? (
                <p className="text-danger-text text-sm">{problems.name}</p>
              ) : null}
            </div>
          ) : null}

          <ul className="border-line bg-canvas-inset flex flex-col gap-1.5 rounded-lg border p-3 text-sm">
            {holders.map((column) => {
              const problem = problems?.bySlug[column.slug] ?? null;
              const outcome = outcomes?.find((entry) => entry.slug === column.slug);
              return (
                <li key={column.slug} className="flex flex-col gap-0.5">
                  <span className="flex items-center gap-1.5">
                    <OutcomeMark
                      outcome={outcome === undefined ? undefined : outcome.ok}
                      isProduction={column.isProduction}
                    />
                    <span className="text-fg font-medium">{column.name}</span>
                    {column.isProduction ? (
                      <Badge tone="production" className="text-[0.625rem]">
                        Production
                      </Badge>
                    ) : null}
                    {outcome !== undefined ? (
                      <span className={outcome.ok ? 'text-success-text' : 'text-danger-text'}>
                        {outcome.ok
                          ? mode === 'rename'
                            ? 'Renamed'
                            : 'Deleted'
                          : mode === 'rename'
                            ? 'Not renamed'
                            : 'Not deleted'}
                      </span>
                    ) : problem !== null ? (
                      <span className="text-danger-text">Stops the rename</span>
                    ) : null}
                  </span>
                  {outcome !== undefined && !outcome.ok ? (
                    <span className="text-danger-text pl-5">{outcome.message}</span>
                  ) : outcome === undefined && problem !== null ? (
                    <span className="text-fg-muted pl-5">{problem}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <UncertainNotice names={uncertain.map((column) => column.name)} subject={name} />

          <UnreadNotice
            names={unread
              .filter((column) => !blockingUnread.includes(column))
              .map((column) => column.name)}
            verb={mode === 'rename' ? 'renamed in' : 'deleted from'}
          />

          {blockingUnread.length > 0 && outcomes === null ? (
            <Alert
              tone="danger"
              title="Nothing is renamed while an environment holding it is unread"
            >
              {`${listNames(blockingUnread.map((column) => column.name))} could not be read just now, and ${
                blockingUnread.length === 1 ? 'holds' : 'hold'
              } ${name}. Renaming the rest would leave the key under its old name there. Try again once ${
                blockingUnread.length === 1 ? 'it has' : 'they have'
              } been read.`}
            </Alert>
          ) : null}

          {refused && holderProblems > 0 && outcomes === null ? (
            <Alert tone="danger" title="Nothing is renamed while any of these has a problem">
              Fix what is listed beside each environment, or rename the key from each
              environment&apos;s own page.
            </Alert>
          ) : null}

          {production && mode === 'delete' && outcomes === null ? (
            <PhraseField phrase={name} value={typed} onChange={setTyped} disabled={running} />
          ) : null}

          {outcomes !== null ? (
            <Alert tone="danger" title="Not every environment changed">
              {`${outcomes.filter((outcome) => outcome.ok).length} of ${outcomes.length} succeeded. The ones that did not still have ${name} as it was.`}
            </Alert>
          ) : null}
          {failure !== null ? <Alert tone="danger">{failure}</Alert> : null}
        </DialogBody>

        <DialogFooter>
          {outcomes === null ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={running}>
                Cancel
              </Button>
              <Button
                variant={mode === 'delete' ? 'danger' : 'primary'}
                onClick={() => void confirm()}
                loading={running}
                disabled={!canRun}
              >
                {verb} {mode === 'rename' ? 'in' : 'from'}{' '}
                {pluralize(holders.length, 'environment')}
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Deleting the keys ticked in the table from the environments chosen in the
 * selection bar.
 *
 * Lists each environment with the keys it holds before anything happens, and
 * names the chosen environments read only as far as their first page, which
 * may also hold some of the keys and are not reached. Where the delete reaches
 * production, production's slug is typed, as the single table's bulk delete
 * in production asks. Once it has run, the dialog stays open on anything that
 * did not succeed, listing each environment's outcome.
 */
export function BulkDeleteAcrossDialog({
  targets,
  uncertain,
  unread = [],
  onOpenChange,
  run,
}: {
  /** Each environment reached, with the ticked keys it holds. */
  targets: readonly (DialogEnvironment & { names: readonly string[] })[];
  uncertain: readonly DialogEnvironment[];
  /** Chosen environments that could not be read here: named as not deleted from. */
  unread?: readonly DialogEnvironment[] | undefined;
  onOpenChange: (open: boolean) => void;
  run: () => Promise<BulkOutcome[]>;
}) {
  const [typed, setTyped] = useState('');
  const [running, setRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<readonly BulkOutcome[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const total = targets.reduce((sum, target) => sum + target.names.length, 0);
  const phrase = bulkDeletePhrase(targets);
  const canRun =
    outcomes === null && !running && total > 0 && (phrase === null || typed === phrase);

  async function confirm() {
    if (!canRun) return;
    setRunning(true);
    setFailure(null);
    try {
      const result = await run();
      if (bulkSucceeded(result)) {
        onOpenChange(false);
        return;
      }
      setOutcomes(result);
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => (running ? undefined : onOpenChange(next))}>
      <DialogContent className="max-w-lg" onPointerDownOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          {phrase !== null ? (
            <Badge tone="production" className="mb-1 self-start">
              Production
            </Badge>
          ) : null}
          <DialogTitle>
            {`Delete ${pluralize(total, 'secret')} from ${pluralize(targets.length, 'environment')}?`}
          </DialogTitle>
          <DialogDescription>
            Each one is deleted separately in each environment, and each is recorded in the audit
            log. Anything reading them keeps working until its next deploy. The versions stay in the
            database.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          <ul className="border-line bg-canvas-inset flex max-h-64 flex-col gap-2 overflow-y-auto rounded-lg border p-3 text-sm">
            {targets.map((target) => {
              const outcome = outcomes?.find((entry) => entry.slug === target.slug);
              const ok =
                outcome === undefined
                  ? undefined
                  : outcome.failed.length === 0 && outcome.notAttempted.length === 0;
              return (
                <li key={target.slug} className="flex flex-col gap-0.5">
                  <span className="flex items-center gap-1.5">
                    <OutcomeMark outcome={ok} isProduction={target.isProduction} />
                    <span className="text-fg font-medium">{target.name}</span>
                    {target.isProduction ? (
                      <Badge tone="production" className="text-[0.625rem]">
                        Production
                      </Badge>
                    ) : null}
                    {outcome !== undefined ? (
                      <span className={ok === true ? 'text-success-text' : 'text-danger-text'}>
                        {`Deleted ${outcome.deleted.length} of ${target.names.length}`}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-fg-muted pl-5 font-mono break-all">
                    {target.names.join(', ')}
                  </span>
                  {outcome !== undefined
                    ? outcome.failed.map((entry) => (
                        <span key={entry.name} className="text-danger-text pl-5">
                          {`${entry.name}: ${entry.message}`}
                        </span>
                      ))
                    : null}
                  {outcome !== undefined && outcome.notAttempted.length > 0 ? (
                    <span className="text-danger-text pl-5">
                      {`Not attempted: ${outcome.notAttempted.join(', ')}. The server was refusing requests by then; try again in a moment.`}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <UncertainNotice names={uncertain.map((column) => column.name)} subject="some of them" />

          <UnreadNotice names={unread.map((column) => column.name)} verb="deleted from" />

          {phrase !== null && outcomes === null ? (
            <PhraseField phrase={phrase} value={typed} onChange={setTyped} disabled={running} />
          ) : null}

          {outcomes !== null ? (
            <Alert tone="danger" title="Not every key was deleted">
              The ones listed in red are still there, as they were.
            </Alert>
          ) : null}
          {failure !== null ? <Alert tone="danger">{failure}</Alert> : null}
        </DialogBody>

        <DialogFooter>
          {outcomes === null ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={running}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={() => void confirm()}
                loading={running}
                disabled={!canRun}
              >
                Delete them
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Before an act: the plain dot (production's colour for production); after: a tick or a cross. */
function OutcomeMark({
  outcome,
  isProduction,
}: {
  outcome: boolean | undefined;
  isProduction: boolean;
}) {
  if (outcome === undefined) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'size-1.5 shrink-0 rounded-full',
          isProduction ? 'bg-production' : 'bg-fg-subtle',
        )}
      />
    );
  }
  return outcome ? (
    <CheckIcon aria-hidden="true" className="text-success-text size-3.5" />
  ) : (
    <CloseIcon aria-hidden="true" className="text-danger-text size-3.5" />
  );
}

/** The environments an act cannot vouch for, said before it runs. */
function UncertainNotice({ names, subject }: { names: readonly string[]; subject: string }) {
  if (names.length === 0) return null;
  const one = names.length === 1;
  return (
    <Alert tone="info" title="May also hold it, not included">
      {`${listNames(names)} ${one ? 'has' : 'have'} more keys than were read here, and ${subject} ${
        subject === 'some of them' ? 'may be' : 'is not'
      } among ${subject === 'some of them' ? 'the rest' : 'the first page'}. ${
        one ? 'It is' : 'They are'
      } left as ${one ? 'it is' : 'they are'}: open ${one ? 'it' : 'each'} on its own to check.`}
    </Alert>
  );
}

/**
 * The environments an act leaves out because they could not be read here
 * (still loading, a read that failed, or no access), said before it runs:
 * whatever a listing kept from an earlier read says, nothing is done there.
 */
function UnreadNotice({
  names,
  verb,
}: {
  names: readonly string[];
  /** "deleted from", "renamed in". */
  verb: string;
}) {
  if (names.length === 0) return null;
  const one = names.length === 1;
  return (
    <Alert tone="info" title="Not included, could not be read">
      {`${listNames(names)} could not be read here, so nothing is ${verb} ${
        one ? 'it' : 'them'
      }. Open ${one ? 'it' : 'each'} on its own, or try again once ${
        one ? 'it has' : 'they have'
      } been read.`}
    </Alert>
  );
}

/** The typed confirmation a production delete asks for. */
function PhraseField({
  phrase,
  value,
  onChange,
  disabled,
}: {
  phrase: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="delete-across-phrase">
        Type <span className="text-fg font-mono font-semibold">{phrase}</span> to confirm
      </Label>
      <Input
        id="delete-across-phrase"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        className="font-mono"
      />
      <p className="text-fg-subtle text-sm">Case-sensitive, and must match exactly.</p>
    </div>
  );
}
