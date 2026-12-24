import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wiring between the screens and the shell that no unit test of either half
 * can see.
 *
 * Each case below is a line that, deleted, leaves every component working on
 * its own and the product visibly wrong — and none of them fails a type check,
 * because what goes missing is a call, not a shape. The screens render only
 * inside the dashboard's session and key machinery, which this suite does not
 * stand up, so the assertion is on the source: blunt, and exactly as precise
 * as the regression it pins.
 */

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

/** The body of the JSX attribute `name={…}`, braces balanced, or `null`. */
function attribute(text: string, name: string): string | null {
  const start = text.indexOf(`${name}={`);
  if (start === -1) return null;
  let depth = 0;
  for (let index = start + name.length + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth === 0) return text.slice(start + name.length + 2, index);
  }
  return null;
}

describe('the notes of an end-to-end encrypted environment are opened before they are shown', () => {
  // The listing carries such a note only sealed, with `note: null`, and every
  // table reads `note`. Handing a table the listing as fetched is the bug
  // that made every saved note look unsaved — see `use-opened-notes.ts`.
  it('on the environment screen', () => {
    const screen = source('./environment-screen.tsx');
    expect(screen).toMatch(
      /const \{ secrets: listing, remember: rememberNotes \} = useOpenedNotes\(secrets\.data, io\)/,
    );
    const table = screen.slice(screen.indexOf('<SecretTable'));
    expect(attribute(table, 'secrets')).toBe('listing');
    // And the notes a save writes go back to it, so the row shows them at once.
    expect(attribute(table, 'onNotesWritten')).toBe('rememberNotes');
  });

  it('in every column of the side-by-side view', () => {
    const hook = source('../../../components/secrets/use-environment-columns.ts');
    expect(hook).toMatch(/io\.openNotes\(listing\.value\.data\)/);
    // And the map the cells read from is built from what that returned.
    expect(hook).toMatch(/new Map\(opened\.map\(/);
  });
});

describe('a rename reaches the breadcrumb trail', () => {
  // The trail names the project and the environment from the shell's own
  // request. A screen that reloaded only its own resource after a rename left
  // the heading on the new name and the crumb above it on the old one.
  it('from the project screen', () => {
    const screen = source('./project-screen.tsx');
    const actions = screen.slice(screen.indexOf('<ProjectActions'));
    expect(attribute(actions, 'onChanged')).toContain('refreshTrail()');
  });

  it('from the environment screen, where the Manage menu now lives', () => {
    const screen = source('./environment-screen.tsx');
    const actions = screen.slice(screen.indexOf('<ProjectActions'));
    expect(attribute(actions, 'onChanged')).toContain('refreshTrail()');
  });

  it('from the environment settings screen', () => {
    const screen = source('./environment-settings-screen.tsx');
    const form = screen.slice(screen.indexOf('<EnvironmentSettingsForm'));
    expect(attribute(form, 'onChanged')).toContain('refreshTrail()');
  });

  it('because the shell hands the screens a way to ask', () => {
    expect(attribute(source('./dashboard-chrome.tsx'), 'value')).toContain('refreshTrail');
  });
});

describe('the environment’s settings open over its page', () => {
  // A dialog rather than a page of their own (`environment-settings-screen.tsx`),
  // so the page under them stays mounted, and has to be told what changed.
  const screen = source('./environment-screen.tsx');

  it('from the Settings button beside the heading, made the dialog’s trigger', () => {
    const actions = attribute(screen, 'actions') ?? '';
    expect(actions).toContain('<EnvironmentSettingsDialog');
    const dialog = actions.slice(actions.indexOf('<EnvironmentSettingsDialog'));
    expect(dialog.indexOf('<SettingsIcon')).toBeGreaterThan(-1);
    expect(dialog.indexOf('<SettingsIcon')).toBeLessThan(
      dialog.indexOf('</EnvironmentSettingsDialog>'),
    );
    // No link to a settings page is left on it.
    expect(screen).not.toContain('appPath.environmentSettings(');
  });

  it('handing it the page’s own reader of the key, so the two never disagree', () => {
    const dialog = screen.slice(screen.indexOf('<EnvironmentSettingsDialog'));
    expect(attribute(dialog, 'keys')).toBe('keys');
    expect(screen).toMatch(/const keys = useEnvironmentKeys\(/);
  });

  it('and the page reads again, in the background, what a change in them changes on it', () => {
    const dialog = screen.slice(screen.indexOf('<EnvironmentSettingsDialog'));
    expect(attribute(dialog, 'onChanged')).toBe('settingsChanged');

    // Stable, so the open dialog is not handed a new handler on every render
    // of the page, which re-renders for reasons of its own.
    const handler = screen.slice(screen.indexOf('const settingsChanged = useCallback('));
    const body = handler.slice(
      0,
      handler.indexOf('[refreshProject, refreshSecrets, setExternalWrites]'),
    );
    expect(body.length).toBeGreaterThan(0);
    // The heading, the production mark the table confirms by, the parent badge
    // and the export policy all come from the project: re-read in the
    // background, whose failure keeps the table and its staged edits.
    expect(screen).toMatch(/const \{ refresh: refreshProject \} = project;/);
    expect(body).toContain('void refreshProject();');
    // A new key retires every value the table holds open, as the page's own
    // rotation does; the key itself is re-read by the dialog, through `keys`.
    expect(body).toMatch(
      /if \(change === 'key'\) \{\s*refreshSecrets\(\);\s*setExternalWrites\(\(current\) => current \+ 1\);/,
    );
    expect(body).not.toMatch(/\.reload\(\)/);
  });
});

describe('an open rotation is not restarted by the page behind it re-rendering', () => {
  // Every caller hands the dialog `target={{ orgId, projectId, envSlug }}`
  // inline, a new object on every render of the page behind it. Keyed on that
  // object, the recipients were re-read mid-rotation and the dialog put back to
  // "ready", offering a second rotation over the first.
  it('keys the recipients read on what the target names, not on the object', () => {
    const dialog = source('../../../components/envkeys/rotation-dialog.tsx');
    expect(dialog).toMatch(/const \{ orgId, projectId, envSlug \} = target;/);
    expect(dialog).toContain('}, [orgId, projectId, envSlug, material.edkVersion]);');
    expect(dialog).not.toMatch(/\}, \[target[,\]]/);
  });
});

describe('the leave guard answers history by its tested rules', () => {
  // `environment-settings-history.test.ts` drives these rules against a
  // history that behaves like a browser's; this pins that the guard is the
  // one running them.
  const guard = source('../../../components/ui/unsaved-changes-guard.tsx');

  it('arms its decoy only with an entry behind the page, counted as the browser counts it', () => {
    expect(guard).toContain('if (entriesBehind(window) < 1) return;');
    expect(guard).not.toContain('window.history.length');
  });

  it('keeps where its decoy is, says when it cannot, and answers each pop by decoyPop', () => {
    expect(guard).toContain('decoy.current = standing ? { at: currentEntryIndex(window) } : null;');
    expect(guard).toContain(
      'markLeaveGuardDecoyExposed(decoy, decoy.current !== null && decoy.current.at === null);',
    );
    expect(guard).toMatch(/switch \(\s*decoyPop\(\{\s*own: isOwnPop\(pending, landedAt\),/);
    expect(guard).toContain('backOnDecoy: backOnDecoy(decoy.current?.at ?? null, landedAt),');
  });

  it('marks its decoy in history state, and adopts one it comes back up on', () => {
    expect(guard).toContain(
      "window.history.pushState(decoyState(window.history.state), '', window.location.href);",
    );
    expect(guard).toMatch(
      /if \(!isDecoyState\(window\.history\.state\)\) return;\s*considered\.current = true;\s*standOnDecoy\(decoy, true\);/,
    );
  });

  it('leaves to the nearest other page, and arms again when its own pop lands on this one', () => {
    expect(guard).toContain('unwind(unwinding, stepsToLeave(window));');
    expect(guard).toMatch(
      /window\.location\.pathname === pending\.from\) \{\s*considered\.current = false;\s*if \(armed\.current\) armDecoy\(decoy, considered\);/,
    );
  });

  it('waits on a timer only where it cannot tell its own pop, and stops it when the pop comes', () => {
    expect(guard).toMatch(/if \(pending\.target === null\) \{\s*pending\.timer = setTimeout\(/);
    expect(guard).toContain('if (unwinding.current === pending) unwinding.current = null;');
    expect(guard).toContain('if (pending?.timer != null) clearTimeout(pending.timer);');
  });
});

describe('the production mark under the settings dialog', () => {
  // After "Mark as production", a failed re-read left the page confirming
  // writes as though the environment were not production. `productionMark`
  // is tested on its own; this pins the page going by it, and catching up.
  const screen = source('./environment-screen.tsx');

  it('comes from the settings’ own read when that is newer than the page’s', () => {
    expect(screen).toContain(
      'const production = useProductionMark(project.data, environment?.isProduction ?? false);',
    );
    expect(screen).toContain('const isProduction = production.isProduction;');
    const dialog = screen.slice(screen.indexOf('<EnvironmentSettingsDialog'));
    expect(attribute(dialog, 'onEnvironmentRead')).toBe('production.settingsRead');
    const settings = source('./environment-settings-screen.tsx');
    expect(settings).toMatch(
      /useEffect\(\(\) => \{\s*if \(loaded !== null\) onEnvironmentRead\(loaded\);\s*\}, \[loaded, onEnvironmentRead\]\);/,
    );
  });

  it('re-reads the project once more when the re-read fails, and says so if it fails again', () => {
    expect(screen).toMatch(
      /void refreshProject\(\)\.then\(\(landed\) => \{\s*if \(!landed\) void refreshProject\(\);\s*\}\);/,
    );
    expect(screen).toContain(
      '<SettingsCatchUpNotice show={project.stale} onRetry={() => void refreshProject()} />',
    );
  });
});

describe('the key is read again when the settings’ Encryption key section opens', () => {
  // Through the page's reader, which read it when the page loaded: another
  // administrator may have rotated or shared it since.
  it('on every opening of the section', () => {
    const settings = source('./environment-settings-screen.tsx');
    const section = settings.slice(
      settings.indexOf('export function EnvironmentEncryptionSettings'),
    );
    expect(section).toMatch(
      /const \{ reload: readKeyAgain \} = keys;\s*useEffect\(\(\) => \{\s*readKeyAgain\(\);\s*\}, \[readKeyAgain\]\);/,
    );
  });
});

describe('the project’s Manage menu edits the description in place', () => {
  // The open menu renders into a portal, which static markup never draws, so
  // the placement is read off the source: directly under Rename, in the same
  // group — no separator between them — and above Delete.
  it('directly below Rename project, in its group', () => {
    const text = source('../../../components/projects/project-actions.tsx');
    const menu = text.slice(
      text.indexOf('<DropdownMenuContent'),
      text.indexOf('</DropdownMenuContent>'),
    );

    const rename = menu.indexOf('Rename project…');
    const description = menu.indexOf('Edit description…');
    const remove = menu.indexOf('Delete project…');
    expect(rename).toBeGreaterThan(-1);
    expect(description).toBeGreaterThan(rename);
    expect(remove).toBeGreaterThan(description);

    const between = menu.slice(rename, description + 'Edit description…'.length);
    expect(between).not.toContain('DropdownMenuSeparator');
    // Gated on its own flag, and opening its own dialog.
    expect(between).toMatch(
      /\{canEditDescription \? \(\s*<DropdownMenuItem onSelect=\{\(\) => setEditingDescription\(true\)\}>\s*Edit description…/,
    );
  });

  it('through a dialog that tells the screen, so the heading re-reads', () => {
    const text = source('../../../components/projects/project-actions.tsx');
    const dialog = text.slice(text.indexOf('<EditDescriptionDialog'));
    expect(attribute(dialog, 'open')).toBe('editingDescription');
    expect(attribute(dialog, 'onSaved')).toBe('onChanged');
  });

  // `projectPatch` has tests of its own. What they cannot see is the rename
  // form using it: sending it, rather than both fields as the dialog opened —
  // which reverted a description saved meanwhile — and disabling Save on it.
  it('the rename form sends only what changed, and Save waits for a change', () => {
    const text = source('../../../components/projects/project-actions.tsx');
    const form = text.slice(
      text.indexOf('export function RenameProjectForm'),
      text.indexOf('function EditDescriptionDialog'),
    );
    expect(form).toMatch(/const patch = projectPatch\(project, name, description\);/);
    expect(form).toMatch(/const unchanged = Object\.keys\(patch\)\.length === 0;/);
    expect(form).toMatch(/if \(submitting \|\| unchanged\) return;/);
    expect(form).toMatch(/api\.patch\(apiPath\.project\(orgId, project\.slug\), patch\)/);
    expect(form).toMatch(/<Button type="submit"[^>]*disabled=\{unchanged\}>\s*Save changes/);
  });

  // A project has no page of its own any more, so its description is read at
  // the top of the Manage menu, which every environment's heading carries, and
  // under the heading of a project with no environment yet.
  it('shown at the top of the Manage menu, and under an empty project’s heading', () => {
    const text = source('../../../components/projects/project-actions.tsx');
    const menu = text.slice(
      text.indexOf('<DropdownMenuContent'),
      text.indexOf('</DropdownMenuContent>'),
    );
    expect(menu.indexOf('{project.description}')).toBeGreaterThan(-1);
    expect(menu.indexOf('{project.description}')).toBeLessThan(menu.indexOf('Members…'));
    const screen = source('./project-screen.tsx');
    expect(attribute(screen, 'description')).toBe('project.data.project.description ?? undefined');
  });
});

describe('the environment switcher', () => {
  const screen = source('./environment-screen.tsx');
  const single = screen.slice(screen.indexOf('function SingleEnvironmentView'));

  // A strip of its own, under the heading — not one more control in the
  // heading's actions. Built once by the screen and drawn by both views.
  it('sits under the heading, not among its actions, in both views', () => {
    expect(attribute(single, 'actions')).not.toContain('switcher');
    expect(single.indexOf('{switcher}')).toBeGreaterThan(single.indexOf('<PageHeader'));
    const multi = source('./multi-environment-screen.tsx');
    expect(attribute(multi, 'actions')).toBe('projectActions');
    expect(multi.indexOf('{switcher}')).toBeGreaterThan(multi.indexOf('<PageHeader'));
  });

  // Every change of view goes through `show`, which writes the address and,
  // when the change takes work off the screen (the single table, or a column),
  // asks the unsaved-changes guard first.
  it('changes the view through the address, asking first when work would go', () => {
    const switcher = screen.slice(screen.indexOf('<EnvironmentSwitcher'));
    expect(attribute(switcher, 'onShow')).toBe('show');
    expect(attribute(switcher, 'viewHref')).toBe('hrefOf');
    expect(screen).toMatch(
      /const drops = shown === null \|\| \[\.\.\.shown\]\.some\(\(slug\) => !slugs\.has\(slug\)\);\s*if \(drops && askBeforeLeaving\(href\)\) return;/,
    );
    // A change of query alone needs no round trip.
    expect(screen).toMatch(/window\.history\.pushState\(null, '', href\)/);
  });

  // Shift+click is the switcher's now: cancelled with `preventDefault`, so the
  // browser never opens a window, and turned into a toggle. Everything else
  // (Ctrl, Cmd, a middle click) is left to the link.
  it('takes Shift+click and Shift+Enter, and leaves every other click to the link', () => {
    const switcher = source('../../../components/projects/environment-switcher.tsx');
    expect(switcher).toMatch(/onClick=\{\(event\) => capsuleClick\(event, environment\.slug\)\}/);
    expect(switcher).toMatch(
      /onKeyDown=\{\(event\) => capsuleKeyDown\(event, environment\.slug\)\}/,
    );
    expect(switcher).toMatch(/interceptCapsuleClick\(event, \(\) => toggle\(slug\)\)/);
    const rule = source('../../../components/projects/environment-view.ts');
    expect(rule).toMatch(
      /if \(flags\.ctrlKey \|\| flags\.metaKey \|\| flags\.altKey\) return 'browser';/,
    );
    expect(rule).toMatch(/event\.preventDefault\(\);\s*onToggle\(\);/);
  });
});

describe('Compare is gone', () => {
  it('from the switcher, the screen and the table', () => {
    const files = [
      '../../../components/projects/environment-switcher.tsx',
      './environment-screen.tsx',
      '../../../components/secrets/secret-table.tsx',
      '../../../components/secrets/secret-row.tsx',
    ];
    for (const file of files) {
      const text = source(file);
      for (const marker of [
        'onCompare',
        'comparedEnvironments',
        'onStopComparing',
        'onComparedUnsavedChange',
        'ComparedValue',
        'useComparedSecrets',
        'Stop comparing',
        'CompareMenu',
        'CompareLegend',
      ]) {
        expect(text, `${file} still mentions ${marker}`).not.toContain(marker);
      }
    }
  });

  it('down to its files', () => {
    for (const file of [
      '../../../components/secrets/compared-value.tsx',
      '../../../components/secrets/use-compared-secrets.ts',
      '../../../components/secrets/absent-row.tsx',
    ]) {
      expect(existsSync(new URL(file, import.meta.url)), file).toBe(false);
    }
  });
});

describe('the first personal override is set from the environment’s menu', () => {
  // The card is drawn only once there is an override in it, so the way to the
  // first one is the "Changes" menu, opening the dialog the card owns.
  const screen = source('./environment-screen.tsx');

  it('offered in every end-to-end encrypted environment', () => {
    expect(screen).toMatch(/const offersOverride = keyFacts\?\.encryptionMode === 'e2ee';/);
    expect(screen).toMatch(/\{canChangeInBulk \|\| offersOverride \? \(/);
    // Behind the plan's lock: a plan without personal overrides draws the item
    // locked rather than opening a dialog that ends in a refusal.
    expect(screen).toMatch(
      /\{offersOverride \? \([\s\S]*?<LockedMenuItem lock=\{overrideLock\} onSelect=\{\(\) => setOverrideFor\(''\)\}>[\s\S]*?Set a personal override…/,
    );
    expect(screen).toMatch(/const overrideLock = usePlanFeature\('personalOverrides'\);/);
  });

  it('opening the set dialog the card owns', () => {
    const card = screen.slice(screen.indexOf('<OverridesCard'));
    expect(attribute(card, 'setting')).toBe('overrideFor');
    expect(attribute(card, 'onSettingChange')).toBe('setOverrideFor');
    // And the dialog is mounted whether the card is drawn or not.
    const component = source('../../../components/overrides/overrides-card.tsx');
    const body = component.slice(component.indexOf('export function OverridesCard'));
    expect(body.indexOf('{shown ? (')).toBeGreaterThan(-1);
    expect(body.indexOf('<Dialog')).toBeGreaterThan(body.indexOf('</Card>'));
    expect(body.indexOf('<ConfirmDialog')).toBeGreaterThan(body.indexOf('</Card>'));
    expect(attribute(body, 'open')).toBe('setting !== null');
  });
});

describe('the account menu offers the admin page to xecret’s staff only', () => {
  // The session's `admin` decides whether the item is drawn; the shell hands
  // the link to the menu only then. Either line deleted leaves both components
  // working — and the item gone for every admin, or drawn for everybody.
  it('built from the session’s answer, and handed to the menu only then', () => {
    const chrome = source('./dashboard-chrome.tsx');
    expect(chrome).toMatch(/const admin = session\.data\.admin === true;/);
    expect(chrome).toMatch(/\{\.\.\.\(admin \? \{ adminHref: appPath\.admin\(\) \} : \{\}\)\}/);
    const shell = source('../../../components/layout/app-shell.tsx');
    expect(shell.slice(shell.indexOf('<UserMenu'))).toContain('{ adminHref }');
  });
});

describe('removing an admin from the Admins tab', () => {
  // `removeAdmin` has tests of its own for the order — the session re-read,
  // then `/app`. What they cannot see is the tab handing it the real router
  // and the session's own refresh: unwired, an admin who removed themselves
  // would stay on a page that now 404s, with "Admin" still in the menu.
  it('goes through `removeAdmin`, with the session’s refresh and the router', () => {
    const tab = source('./admin-admins.tsx');
    const confirm = attribute(tab.slice(tab.indexOf('<ConfirmDialog')), 'onConfirm') ?? '';
    expect(confirm).toContain('await removeAdmin(target, {');
    expect(confirm).toContain('refresh,');
    expect(confirm).toContain('navigate: (href) => router.replace(href),');
    expect(tab).toMatch(/const \{ refresh \} = useSession\(\);/);
  });
});

describe('the shell catches up with a lock through its coordinator', () => {
  // `lock-catch-up.ts` decides when the shell re-reads the session, and its own
  // tests pin how. What they cannot see is the shell actually using it — armed
  // while the unlocked dashboard is drawn, told about every answer, and the only
  // way the session is ever re-read. A re-read that went around it would land
  // on the lock screen with the one-at-a-time guard down, and re-read again.
  const chrome = source('./dashboard-chrome.tsx');

  it('is armed while the unlocked dashboard is drawn, and hears every answer', () => {
    expect(chrome).toMatch(
      /if \(!unlockedShell\) return;\s*return lockCatchUp\.arm\(\{ awaitKeys: keysObtainable \}\);/,
    );
    // Keys are awaited only where a `VaultProvider` is mounted: the unlocked
    // branch with organisations. The screen with none mounts no provider, and a
    // grace period there locked the whole account's session on every cold load.
    expect(chrome).toMatch(
      /const keysObtainable = unlockedShell && \(memberships\?\.length \?\? 0\) > 0;/,
    );
    expect(chrome).toMatch(/if \(organizations\.length === 0\) \{/);
    expect(chrome).toMatch(
      /lockCatchUp\.answered\(\);\s*\}, \[lockCatchUp, session\.data, session\.error\]\);/,
    );
  });

  it('is the only way the session is re-read', () => {
    // The resource's own reload goes to the coordinator, and nowhere else.
    expect(chrome.match(/session\.reload/g)).toEqual(['session.reload']);
    expect(chrome).toMatch(/createLockCatchUp\(\{ reload: session\.reload,/);

    expect(attribute(chrome, 'onUnlocked')).toBe('reloadSession');
    expect(attribute(chrome, 'onRetry')).toBe('reloadSession');
    expect(attribute(chrome, 'onCreated')).toBe('reloadSession');
    expect(attribute(chrome, 'value')).toContain('refresh: reloadSession');
  });

  it('locks through it, so a lock re-reads the session whatever its request answered', () => {
    expect(chrome).toMatch(/const lock = lockCatchUp\.lock;/);
  });
});

describe('staged work survives a lock it cannot be saved through', () => {
  // Both rules are pure functions with tests of their own. What those tests
  // cannot see is the screen still calling them: unwired, each fails silently
  // in exactly the case it exists for.
  it('the listing keeps its rows when a re-read is refused as locked', () => {
    // Every save re-reads the listing, and a refusal that replaced the rows
    // unmounted the table and every staged edit in it.
    const screen = source('./environment-screen.tsx');
    const hook = screen.slice(screen.indexOf('function useSecretList'));
    expect(hook).toMatch(
      /\.catch\(\(cause: unknown\) => \{\s*if \(controller\.signal\.aborted\) return;[\s\S]*?setState\(\(current\) =>\s*listingAfterFailure\(current, path, cause, \{ background: request\.background \}\),?\s*\);/,
    );
    // And a background re-read, the one a settings change asks for, is the
    // only kind that says so.
    expect(hook).toMatch(
      /refresh: useCallback\(\s*\(\) => setRequest\(\(current\) => \(\{ attempt: current\.attempt \+ 1, background: true \}\)\)/,
    );
    expect(hook).toMatch(
      /reload: useCallback\(\s*\(\) => setRequest\(\(current\) => \(\{ attempt: current\.attempt \+ 1, background: false \}\)\)/,
    );
  });

  it('the browser is asked about staged edits by the one rule that knows about sign-outs', () => {
    const guard = source('../../../components/ui/unsaved-changes-guard.tsx');
    const handler = guard.slice(guard.indexOf('const onBeforeUnload'));
    expect(handler.slice(0, handler.indexOf('event.preventDefault()'))).toMatch(
      /if \(!asksBeforeUnload\(unwinding\.current !== null\)\) return;/,
    );
  });
});

describe('every sign-out leaves in the same order', () => {
  // Redirects suppressed before the revoke; a departure on purpose — no "Leave
  // site?" — only once the revoke is confirmed; the keys released and the page
  // left whatever the revoke did. A failed revoke may leave the session live,
  // and the browser must still be allowed to ask.
  it.each([
    ['the account menu and the bare frame', '../../../components/layout/sign-out.tsx'],
    ['the lock screen', './lock-screen.tsx'],
    ['the invitation screen', '../../(auth)/invite/[token]/invite-screen.tsx'],
  ])('%s', (_where, path) => {
    const text = source(path);
    expect(text).toMatch(
      /beginSignInRedirect\(\);[\s\S]*?try \{\s*destination = await endSession\(\);\s*beginLeavingPage\(\);\s*\} finally \{[\s\S]*?releaseVaultKeys\(\);/,
    );
  });
});

describe('`/app?to=plans` opens the organisation’s plans', () => {
  // Where the pricing page sends a visitor who already has an account: their
  // organisation's plans page, with its checkout — or, in several, a choice of
  // which one to upgrade.
  it('the page reads the intent, and the screen opens the plans with it', () => {
    const page = source('../app/page.tsx');
    expect(page).toMatch(/intent=\{to === 'plans' \? 'plans' : null\}/);
    const screen = source('./organizations-screen.tsx');
    expect(screen).toMatch(/const open = intent === 'plans' \? appPath\.orgPlans : appPath\.org;/);
    expect(screen).toContain('router.replace(open(only.id))');
    expect(screen).toContain('href={open(organization.id)}');
  });
});

describe('a page with no account to show still has a way out', () => {
  // "Could not load your account" and "You are not a member of any
  // organisation" are drawn without the shell, so without the account menu
  // either — the frame carries its own Sign out, the same one the menu uses.
  it('the account menu signs out through the shared function', () => {
    expect(source('../../../components/layout/user-menu.tsx')).toMatch(
      /await signOutAndLeave\(\);/,
    );
  });

  it('the bare frame offers it on both pages, and not while already leaving', () => {
    const chrome = source('./dashboard-chrome.tsx');
    expect(chrome).toMatch(/<ChromeFrame signOut>\s*<ErrorState subject="your account"/);
    expect(chrome).toMatch(/<ChromeFrame signOut>\s*<EmptyState/);
    expect(chrome).toMatch(/\{signOut \? <SignOutButton \/> : null\}/);
    expect(chrome).toMatch(/function ChromeNotice[\s\S]*?<ChromeFrame>/);
  });
});

describe('the plan, read once and locked before it is asked', () => {
  // The shell reads `GET …/entitlements` once per organisation it describes,
  // and nothing asks again on a timer: the database the API reads is on a plan
  // where a poll from every open tab would be the largest load put on it.
  it('is read by the shell, once, for the organisation it describes', () => {
    const chrome = source('./dashboard-chrome.tsx');
    expect(chrome.match(/<PlanEntitlementsProvider/g)).toHaveLength(1);
    expect(chrome).toMatch(/orgId=\{currentOrg\?\.id \?\? null\}/);
    expect(chrome).toMatch(/owner=\{canAdminister\(currentOrg \?\? null, 'billing\.manage'\)\}/);
  });

  it('never asks on a timer, only on focus and on a press', () => {
    const provider = source('../../../components/plans/plan-entitlements.tsx');
    expect(provider).not.toMatch(/setInterval|setTimeout|refetchInterval/);
    expect(provider.match(/useApiResource</g)).toHaveLength(1);
    expect(provider).toMatch(/window\.addEventListener\('focus', onFocus\)/);
    expect(provider).toMatch(/rechecksOnFocus\(readAt\.current, now/);
  });

  it('re-reads the plan when a locked control is pressed', () => {
    const lock = source('../../../components/plans/plan-lock.tsx');
    expect(lock).toMatch(
      /pending\.current = pressAt\(form, Date\.now\(\)\);\s*void view\.recheck\(\);/,
    );
    expect(lock).toMatch(
      /if \(continuesPress\(waiting, lock, Date\.now\(\)\)\) proceed\(waiting\);/,
    );
  });

  // The refusal the project-create flow used to show was the server's own
  // sentence; a race now gets the lock's words, inline.
  it('answers a plan refusal in the create-project flow with the lock’s notice', () => {
    const dialog = source('../../../components/projects/create-project-dialog.tsx');
    expect(dialog).toMatch(/if \(isPlanRefusal\(cause\)\) \{\s*setPlanError\(cause\);/);
    expect(dialog).toContain('<PlanLockNotice error={planError} />');
  });

  it('opens an organisation created past the free allowance on its plans page', () => {
    const dialog = source('../../../components/organizations/create-organization-dialog.tsx');
    expect(dialog).toMatch(
      /awaiting\s*\?\s*appPath\.orgPlans\(created\.organization\.id\)\s*:\s*appPath\.org\(created\.organization\.id\)/,
    );
    expect(dialog).toContain('freeAllowanceNotice(view.entitlements)');
    expect(dialog).toMatch(/<LockedAction lock=\{createLock\}>\s*<Button\s+type="submit"/);
  });

  it('puts the banner above every page of an organisation awaiting a plan', () => {
    const chrome = source('./dashboard-chrome.tsx');
    expect(chrome).toMatch(/<AwaitingPlanBanner[\s\S]*?\{children\}/);
  });
});

// Names are not unique, and approving a CLI device for the wrong one of two
// organisations called the same thing hands it the wrong secrets. Every
// organisation on the consent screen carries the end of its id.
describe('the CLI consent screen', () => {
  it('labels every organisation in the picker, and the only one, with the end of its id', () => {
    const screen = source('../../(auth)/cli/authorize/authorize-screen.tsx');
    expect(screen).toMatch(
      /<SelectItem key=\{org\.id\} value=\{org\.id\}>\s*<OrganizationLabel name=\{org\.name\} id=\{org\.id\} \/>/,
    );
    expect(screen).toMatch(
      /<OrganizationLabel name=\{organizations\[0\]\.name\} id=\{organizations\[0\]\.id\} \/>/,
    );
  });
});

// A screen reader reads an aria-label aloud, and an organisation's id is
// thirty-six characters of hex. The members table is named by the
// organisation's name.
describe('the members table', () => {
  it('is labelled with the organisation’s name, never its id', () => {
    const screen = source('./members-screen.tsx');
    expect(screen).toMatch(
      /aria-label=\{organization === null \? 'Members' : `Members of \$\{organization\.name\}`\}/,
    );
    expect(screen).not.toMatch(/Members of \$\{orgId\}/);
  });
});

describe('the side-by-side editor, where a static render cannot see', () => {
  const grid = source('../../../components/secrets/environment-grid.tsx');
  const cell = source('../../../components/secrets/environment-grid-cell.tsx');
  const field = source('../../../components/secrets/value-field.tsx');

  it('forgets the "Reveal all" snapshot when it masks, by hand, on the clock or on a hidden tab', () => {
    expect(grid).toMatch(/const mask = \(\) => \{\s*setRevealedAll\(false\);\s*forgetValues\(\);/);
    expect(grid).toMatch(/if \(revealedAll\) \{\s*setRevealedAll\(false\);\s*forgetValues\(\);/);
  });

  it('re-reads a renamed environment fresh, dropping the snapshot filed under the old name', () => {
    const rename = grid.slice(grid.indexOf('await renameInEach('));
    const handler = rename.slice(0, rename.indexOf('return outcomes;'));
    expect(handler).toContain('data.reloadFresh(done)');
    expect(handler).not.toMatch(/data\.reload\(done\)/);
  });

  it('refuses the whole rename while any holder has a problem', () => {
    expect(grid).toMatch(
      /const refused = problems !== null && !renameRunnable\(problems, holders\.length\);/,
    );
    expect(grid).toMatch(/const canRun =[\s\S]*?!refused;/);
  });

  it('names the environments a rename or delete did not check, in its report', () => {
    // Both reports pass them to `summarizeAcross`, which says they were not checked.
    expect(
      grid.match(
        /summarizeAcross\(\s*(?:DELETED|RENAMED),[^;]*?uncertain\.map\(\(column\) => column\.name\)/g,
      ),
    ).toHaveLength(2);
    // And the dialog lists them before anything happens.
    expect(grid).toContain('title="May also hold it, not included"');
  });

  it('holds a note in production for the confirmation, and counts a note being typed', () => {
    expect(cell).toMatch(
      /if \(!column\.isProduction && !needsServerDisclosure\(serverMode, disclosureKey\)\) \{\s*return writeNote\(next\);\s*\}/,
    );
    expect(cell).toMatch(/title=\{`Save the note on \$\{secretName\} in \$\{column\.name\}\?`\}/);
    expect(cell).toMatch(/const dirty = \(editing && draft !== baseline\) \|\| noteDirty;/);
    expect(cell).toMatch(/onNoteDirtyChange=\{setNoteDirty\}/);
    expect(field).toMatch(
      /const noteDirty = editingNote && draft\.trim\(\) !== \(note \?\? ''\)\.trim\(\);/,
    );
  });

  // A server-encrypted environment's IO sends a note in clear, as it sends a
  // value: the first note of the page there waits for the same disclosure and
  // checkbox, worded for the note, and counts as the column's acknowledgement
  // only once it has landed.
  it('holds a note in a server-encrypted environment for the disclosure', () => {
    const dialog = cell.slice(cell.indexOf('{pendingNote !== null ? ('));
    const note = dialog.slice(0, dialog.indexOf(') : null}'));
    expect(note).toContain('<WriteConfirmDialog');
    expect(note).toContain('production={column.isProduction}');
    expect(note).toContain('serverReadable={serverMode ? [column.name] : []}');
    expect(note).toContain('subject="note"');
    expect(note).toMatch(
      /await writeNote\(pendingNote\.note\);[\s\S]*?if \(serverMode\) acknowledgeServerWrite\(disclosureKey\);\s*pendingNote\.settle\(true\);/,
    );
    const dialogSource = source('../../../components/secrets/write-confirm-dialog.tsx');
    expect(dialogSource).toContain('serverReadableNotice(serverReadable, subject)');
    expect(dialogSource).toMatch(/will be able to read the \{subject\}(?:\{' '\})?\s+written/);
  });

  it('confirms a cell write into production or a server-encrypted environment first', () => {
    expect(cell).toMatch(
      /if \(column\.isProduction \|\| needsServerDisclosure\(serverMode, disclosureKey\)\) \{\s*setConfirming\(true\);/,
    );
    expect(cell).toMatch(/serverReadable=\{serverMode \? \[column\.name\] : \[\]\}/);
  });

  it('confirms a create that reaches production or a server-encrypted environment first', () => {
    expect(grid).toMatch(/if \(createDisclosure\(draftTargets\(draft\)\)\.confirm\) \{/);
    expect(grid).toMatch(/serverReadable=\{disclosure\.serverReadable\}/);
  });

  it('retries a link to production with the confirmation only after the warning, in cells, creates and copies', () => {
    expect(cell).toMatch(/confirmCrossesProtection: confirmCrossing,/);
    expect(cell).toMatch(/const crossing = confirmCrossing \? null : crossingMessage\(cause\);/);
    expect(grid).toMatch(/confirmCrossingIn: draft\.confirmCrossing,/);
    expect(grid).toMatch(/setCopying\(\{ \.\.\.copying, confirmCrossing: true \}\);/);
  });
});
