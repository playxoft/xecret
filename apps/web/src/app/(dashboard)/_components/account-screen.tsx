'use client';

import { useState } from 'react';

import { api, errorMessage } from '@/lib/api';
import { THEME_LABELS } from '@/lib/theme';
import type { ThemePreference } from '@/lib/theme';
import { useTheme } from '@/components/layout';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Label,
  MonitorIcon,
  MoonIcon,
  Skeleton,
  SunIcon,
  Switch,
  useToast,
} from '@/components/ui';
import { apiPath } from '../_lib/paths';
import { useApiResource } from '../_lib/use-api-resource';
import { useSession } from './session';

/**
 * The account settings' first sections: who this account is, how xecret
 * looks, and what it emails this person about.
 *
 * Security controls — password, vault, devices — live in `security-screen.tsx`,
 * and the irreversible actions in `danger-screen.tsx`. The split mirrors how
 * people arrive: routine personalisation should not share a screen with the
 * controls that end sessions or accounts. Each section is its own route in the
 * settings frame; see `settings-sections.ts`.
 */

const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; Icon: typeof SunIcon }> = [
  { value: 'light', Icon: SunIcon },
  { value: 'dark', Icon: MoonIcon },
  { value: 'system', Icon: MonitorIcon },
];

/** The cap the endpoint enforces, mirrored so the field can count down to it. */
const NAME_MAX_LENGTH = 120;

/**
 * Profile — `/app/settings/account`, the address the account menu's "Account
 * settings" has always opened.
 */
export function ProfileSettings() {
  const { user } = useSession();

  return (
    <div className="flex flex-col gap-6">
      {/* The `id` is the fragment links from before the sections had
          addresses carry (`…/account#profile`), and `data-settings-section`
          keeps a jump to it clear of the sticky top bar (`globals.css`). */}
      <Card id="profile" data-settings-section>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
          <CardDescription>
            Your name is yours to change and is what teammates see next to your work. Your email
            address comes from your sign-in provider and is what the audit log identifies you by, so
            it is not editable here.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <NameForm />
          <Field label="Email">
            <Input value={user.email} readOnly disabled />
          </Field>
          {user.emailVerified ? null : (
            <Alert tone="warning" title="This address is not verified">
              Sign out and follow the link in the verification email. An unverified address cannot
              start a new session.
            </Alert>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** Appearance — the theme, which is this browser's and not the account's. */
export function AppearanceSettings() {
  const { preference, setPreference } = useTheme();

  return (
    <div className="flex flex-col gap-6">
      <Card id="appearance" data-settings-section>
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
          <CardDescription>
            Stored in this browser only, so it never travels with your account.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {/* A radio group rather than a toggle: "System" is a third state, and
              it is the one most people want back once they have left it. */}
          <fieldset>
            <legend className="sr-only">Theme</legend>
            <div className="flex flex-wrap gap-2">
              {THEME_OPTIONS.map(({ value, Icon }) => (
                <label
                  key={value}
                  className={
                    preference === value
                      ? 'border-accent bg-accent-tint text-accent-text flex cursor-pointer items-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium'
                      : 'border-line text-fg-muted hover:bg-surface-hover flex cursor-pointer items-center gap-2 rounded-lg border px-3.5 py-2 text-sm transition-colors'
                  }
                >
                  <input
                    type="radio"
                    name="theme"
                    value={value}
                    checked={preference === value}
                    onChange={() => setPreference(value)}
                    className="sr-only"
                  />
                  <Icon aria-hidden="true" className="size-4" />
                  {THEME_LABELS[value]}
                </label>
              ))}
            </div>
          </fieldset>
        </CardContent>
      </Card>
    </div>
  );
}

/** `GET /api/auth/account/notifications`, as `NotificationPreferencesPayload` has it. */
export interface NotificationPreferencesResponse {
  preferences: { readAlertEmails: boolean };
}

/** The switch's own id, which its label points at. */
const READ_ALERT_EMAILS_ID = 'read-alert-emails';

/**
 * Notifications: what xecret emails this person about. One switch today,
 * "Email me about new read locations", which the read-alert digest links to.
 *
 * ── Whose switch it is ──
 * The person's, across every organisation they own or administer, and nobody
 * else's. Each environment keeps its own switch for whether its reads are
 * noted at all (its policy settings); this one only decides whether the
 * digest is mailed to *you*. Off, the reads are still recorded and listed, and
 * the other owners and admins are still mailed, which the description says,
 * because "I switched the alert off" is easy to mistake for "nobody is told".
 *
 * Saved as it is flipped, like the environment's policy switches: one setting
 * needs no form. Until the stored value has loaded, a placeholder stands where
 * the switch will be (and after a failed load the switch is drawn disabled),
 * so the first paint never invites a change against a value not yet known.
 */
export function NotificationSettings() {
  const { toast } = useToast();
  const resource = useApiResource<NotificationPreferencesResponse>(apiPath.accountNotifications());
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // What was just chosen, shown while it is saved and until the re-read lands,
  // so the switch does not flick back to the old value in between.
  const [chosen, setChosen] = useState<boolean | null>(null);

  const stored = resource.data?.preferences.readAlertEmails ?? null;
  const checked = chosen ?? stored ?? true;

  async function change(next: boolean) {
    if (saving) return;
    setSaving(true);
    setProblem(null);
    setChosen(next);
    try {
      await api.patch(apiPath.accountNotifications(), { readAlertEmails: next });
      toast({
        variant: 'success',
        title: next ? 'Read location emails are on' : 'Read location emails are off',
      });
      await resource.reload();
    } catch (cause) {
      setProblem(errorMessage(cause));
    } finally {
      setChosen(null);
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card id="notifications" data-settings-section>
        <CardHeader>
          <CardTitle>Notifications</CardTitle>
          <CardDescription>
            What xecret emails you about. These settings are yours alone: they change nothing for
            anybody else in your organisations.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {resource.error !== null && resource.data === null ? (
            <Alert tone="danger" title="Your notification settings could not be loaded">
              <div className="flex flex-col items-start gap-2">
                <span>{errorMessage(resource.error)}</span>
                <Button variant="secondary" size="sm" onClick={() => void resource.reload()}>
                  Try again
                </Button>
              </div>
            </Alert>
          ) : null}

          <div className="border-line rounded-lg border p-3.5">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <Label htmlFor={READ_ALERT_EMAILS_ID}>Email me about new read locations</Label>
                <p className="text-fg-muted mt-1 text-sm leading-5">
                  When an environment with read alerts on, in an organisation you own or administer,
                  is read from a network or device it has not been read from before, you get an
                  email listing what is new: at most one a day for each organisation. Switching this
                  off stops the email for you only. The reads are still recorded and listed in each
                  environment’s policy settings, and the other owners and admins still get the
                  email.
                </p>
              </div>
              {stored === null && resource.error === null ? (
                <div aria-busy="true" aria-label="Loading your setting" className="shrink-0">
                  <Skeleton className="h-[1.3rem] w-[2.3rem] rounded-full" />
                </div>
              ) : (
                <Switch
                  id={READ_ALERT_EMAILS_ID}
                  checked={checked}
                  disabled={stored === null || saving}
                  aria-busy={saving || undefined}
                  onCheckedChange={(next) => void change(next)}
                />
              )}
            </div>
            {problem !== null ? (
              <p role="alert" className="text-danger-text mt-2 text-sm leading-5">
                {problem}
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * Whether the name field holds something other than the saved name, read the
 * way a save would send it: trimmed, and empty meaning "no name". Save is
 * offered only while this is true — a button that would send the stored value
 * back is a button that does nothing and audits it.
 */
export function displayNameChanged(saved: string | null, draft: string): boolean {
  return draft.trim() !== (saved ?? '');
}

/**
 * The one editable thing about an account.
 *
 * ── Why an empty field is a valid save ──
 * Because the alternative is a name somebody cannot get rid of. Clearing it
 * sends `null`, and the account goes back to being identified by its email
 * address — which is what it was identified by all along in the audit log, and
 * what the member lists fall back to. So the field is not required, and the
 * button is disabled only while nothing has changed.
 *
 * The session is re-read rather than patched locally: the display name is on
 * screen in the user menu and in member lists this component does not own, and
 * `refresh` is the seam that exists for exactly this.
 */
function NameForm() {
  const { user, refresh } = useSession();
  const { toast } = useToast();

  const [name, setName] = useState(user.displayName ?? '');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const trimmed = name.trim();
  const tooLong = trimmed.length > NAME_MAX_LENGTH;
  const unchanged = !displayNameChanged(user.displayName, name);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || unchanged || tooLong) return;

    setSaving(true);
    setProblem(null);
    try {
      await api.patch(apiPath.account(), { displayName: trimmed.length === 0 ? null : trimmed });
      // The field holds what was *sent*, which is the trimmed form. Without
      // this, saving "  Ada  " left the box holding the spaces while the session
      // came back with "Ada" — so `unchanged` was false, the button stayed
      // enabled, and pressing it again re-sent a value the server already had.
      setName(trimmed);
      toast({ variant: 'success', title: 'Name updated' });
      // Not awaited for the toast's sake, but awaited before the button comes
      // back: `unchanged` is computed from the session, so returning the form to
      // its resting state is the refresh landing.
      await refresh();
    } catch (cause) {
      setProblem(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} noValidate className="flex flex-col gap-3">
      <Field
        label="Name"
        hint="Shown to teammates in member lists. Leave it empty to be identified by your email address."
        // The length is reported rather than enforced with `maxLength`: a name
        // seeded from a provider can arrive over the limit, and silently
        // swallowing the end of it as somebody edits is worse than saying so.
        //
        // The live count first, not the last attempt's message: a save that
        // failed and a name since typed past the limit are two different
        // problems, and the stale one used to hide the one the user could act
        // on — leaving a disabled button with no explanation beside it.
        error={
          tooLong
            ? `That name is ${trimmed.length} characters; the limit is ${NAME_MAX_LENGTH}.`
            : problem
        }
      >
        <Input
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            // The message described the name that failed, and this is no longer
            // that name.
            setProblem(null);
          }}
          placeholder="Not set"
          autoComplete="name"
        />
      </Field>

      <div className="flex justify-end">
        <Button type="submit" variant="primary" loading={saving} disabled={unchanged || tooLong}>
          Save name
        </Button>
      </div>
    </form>
  );
}
