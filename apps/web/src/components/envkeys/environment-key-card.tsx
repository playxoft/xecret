'use client';

import { useState } from 'react';

import { formatAbsoluteTime } from '@/lib/format';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from '@/components/ui';
import { EncryptionUpgradePanel } from './encryption-upgrade-panel';
import { EnvKeyUnavailableState } from './env-key-notice';
import type { EnvironmentRef } from './env-keys';
import { PendingSharesBanner } from './pending-shares';
import { RotationDialog } from './rotation-dialog';
import type { EnvironmentKeyHandle } from './use-environment-keys';

/**
 * The environment's key, in its settings.
 *
 * ── Why rotation lives here as well as in the banner ──
 * The banner on the environment screen fires on `needsRotation` — after somebody
 * has lost access — and it is the case that matters most. But rotation is also a
 * routine hygiene act: a laptop was stolen, a contractor's engagement ended
 * without their account being removed yet, a quarter turned over. A control that
 * only appeared after a revocation would make the deliberate version of the same
 * act something an administrator had to manufacture a revocation to reach.
 *
 * ── What the card says about a `server`-mode environment ──
 * Such an environment has no client key at all — it predates end-to-end
 * encryption, and the server can read its values. The card says so plainly and,
 * to somebody who may manage the environment, offers the way out: an in-place
 * upgrade to end-to-end encryption (`encryption-upgrade-panel.tsx`), after which
 * the rest of this card appears as it does for every other environment.
 *
 * ── Whose reader of the key ──
 * The environment page's. The settings open in a dialog over that page, which
 * holds the same key open for its own table and its banners, and two readers
 * of one key are two answers that can disagree: a share made here left the
 * page's "waiting for a key" banner counting people who already had one, and
 * an empty environment the page upgraded on its own left this card offering
 * an upgrade that had already happened. So the card is handed the page's
 * `keys` and reads nothing itself: whatever either does to the key, both show.
 * A rotation or an upgrade is also reported through `onKeyChanged`, for the
 * page to drop the values its table holds open under the key that was retired.
 */
export function EnvironmentKeyCard({
  orgId,
  projectId,
  envSlug,
  environmentName,
  isProduction,
  canManage,
  keys,
  onKeyChanged,
}: EnvironmentRef & {
  environmentName: string;
  isProduction: boolean;
  /** Rotation is `environment.update`. Everyone else reads the state only. */
  canManage: boolean;
  /** The environment page's reader of this environment's key (`useEnvironmentKeys`). */
  keys: EnvironmentKeyHandle;
  /** Called once the key has been rotated, or the environment upgraded to one. */
  onKeyChanged?: () => void;
}) {
  const [rotating, setRotating] = useState(false);

  function keyChanged() {
    keys.reload();
    onKeyChanged?.();
  }

  const material = keys.state.status === 'open' ? keys.state.material : null;
  const keyState =
    keys.state.status === 'open' || keys.state.status === 'server' ? keys.state.keys : null;
  const pendingCount = keyState?.pendingGrants?.length ?? 0;
  const missingCount = keyState?.missingGrants?.length ?? 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Encryption key</CardTitle>
        <CardDescription>
          The key this environment&apos;s values are encrypted under. It exists only in the browsers
          of the people who hold a grant on it, never on the server.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {keys.state.status === 'loading' ? (
          <Skeleton className="h-16 w-full" />
        ) : keys.state.status === 'error' ? (
          <Alert tone="danger" title="Could not read this environment’s key state">
            <p>Reload the page and try again.</p>
          </Alert>
        ) : keys.state.status === 'server' ? (
          <EncryptionUpgradePanel
            target={{ orgId, projectId, envSlug }}
            environmentName={environmentName}
            isProduction={isProduction}
            canManage={canManage}
            placement="card"
            onUpgraded={keyChanged}
          />
        ) : keys.state.status === 'unavailable' ? (
          <EnvKeyUnavailableState reason={keys.state.reason} onRetry={keys.reload} />
        ) : (
          <>
            <dl className="grid gap-3 sm:grid-cols-2">
              <div>
                <dt className="text-fg-subtle text-sm">Key version</dt>
                <dd className="text-fg font-mono text-sm">
                  {keys.state.keys.activeEdk?.version ?? 'None'}
                </dd>
              </div>
              <div>
                <dt className="text-fg-subtle text-sm">Highest secret version stored</dt>
                <dd className="text-fg font-mono text-sm">
                  {keys.state.keys.currentMaxSecretVersion}
                </dd>
              </div>
            </dl>

            {/*
              `=== true` rather than truthiness: the field is `boolean | null`,
              and `null` means the server did not compute it for this caller
              rather than "no". The two render the same today — no banner — but
              writing the comparison out is what stops a later `!needsRotation`
              from turning "unknown" into a reassurance.
            */}
            {keys.state.keys.needsRotation === true ? (
              <Alert tone="warning" title="A revocation here is only half done">
                <p>
                  Somebody&apos;s grant was deleted and the key they held has not been replaced. The
                  copy they already have still opens anything written from now on.
                </p>
              </Alert>
            ) : null}

            {/*
              The other direction, and the one nothing reported until now: people
              who may read this environment and hold no key for it. They see every
              secret name and can decrypt none of them, which looks from their
              side like a bug in the product rather than a share nobody has made
              yet — so the person who *can* fix it is the one who has to be told.
            */}
            {missingCount > 0 ? (
              <Alert tone="warning" title="Somebody here cannot read anything">
                <p>
                  {missingCount === 1
                    ? 'One principal has access to this environment and holds no key for it.'
                    : `${missingCount} principals have access to this environment and hold no key for it.`}{' '}
                  They can see every secret name and decrypt none of them until somebody who holds
                  the key shares it.
                </p>
              </Alert>
            ) : null}

            {material !== null && pendingCount > 0 ? (
              <PendingSharesBanner
                target={{ orgId, projectId, envSlug }}
                material={material}
                pendingCount={pendingCount}
                onShared={keys.reload}
              />
            ) : null}

            {canManage && material !== null ? (
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="secondary" onClick={() => setRotating(true)}>
                  Rotate the key
                </Button>
                <p className="text-fg-subtle text-sm">
                  Generates a new key and re-shares it with everyone still entitled to it. Existing
                  values stay readable.
                </p>
              </div>
            ) : null}
          </>
        )}
      </CardContent>

      {material !== null ? (
        <RotationDialog
          target={{ orgId, projectId, envSlug }}
          material={material}
          environmentName={environmentName}
          isProduction={isProduction}
          open={rotating}
          onOpenChange={setRotating}
          onRotated={keyChanged}
        />
      ) : null}
    </Card>
  );
}

/** "Last seen" for a pin, where a card wants to show one. */
export function seenAt(iso: string): string {
  return formatAbsoluteTime(iso);
}
