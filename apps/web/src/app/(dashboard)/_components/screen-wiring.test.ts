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

  it('in every environment of the stacked view', () => {
    const hook = source('../../../components/secrets/use-environment-columns.ts');
    expect(hook).toMatch(/io\.openNotes\(listing\.value\.data\)/);
    // And the map the cells read from is built from what that returned.
    expect(hook).toMatch(/new Map\(opened\.map\(/);
  });
});

describe('a rename reaches the breadcrumb trail', () => {
  // The trail names the project from the shell's own request. A screen that
  // reloaded only its own resource after a rename left the heading on the new
  // name and the crumb above it on the old one.
  it('from the environment screen, which draws the project’s address and every environment’s', () => {
    const screen = source('./environment-screen.tsx');
    const props = screen.slice(screen.indexOf('const projectActions: ProjectActionsProps | null'));
    expect(props.slice(0, props.indexOf(': null;'))).toMatch(
      /onChanged: \(\) => \{[\s\S]*?refreshTrail\(\);/,
    );
    // The one Manage menu: its items in each view's Settings menu, and its own
    // button for the project with no environment.
    const empty = screen.slice(screen.indexOf('<EmptyProjectView'));
    expect(attribute(empty, 'projectActions')).toBe(
      'projectActions === null ? null : <ProjectActions {...projectActions} />',
    );
    for (const view of [screen, source('./multi-environment-screen.tsx')]) {
      expect(view).toContain('<ProjectActions {...projectActions}>{settingsMenu}</ProjectActions>');
    }
  });

  it('while an environment’s rename has nothing to tell it: the trail names no environment', () => {
    const chrome = source('./dashboard-chrome.tsx');
    const builder = chrome.slice(chrome.indexOf('export function buildBreadcrumbs'));
    const body = builder.slice(0, builder.indexOf('\n}\n'));
    expect(body).not.toContain('envSlug');
    expect(body).not.toContain('appPath.environment');
    const settings = source('./environment-settings-screen.tsx');
    const form = settings.slice(settings.indexOf('<EnvironmentSettingsForm'));
    // The page re-reads the project, which is where its heading and switcher
    // take the new name from.
    expect(attribute(form, 'onChanged')).toBe('reload');
  });

  it('because the shell hands the screens a way to ask', () => {
    expect(attribute(source('./dashboard-chrome.tsx'), 'value')).toContain('refreshTrail');
  });
});

describe('the environment’s settings open over its page', () => {
  // A dialog rather than a page of their own (`environment-settings-screen.tsx`),
  // so the page under them stays mounted, and has to be told what changed.
  const screen = source('./environment-screen.tsx');

  it('from the Settings menu’s "Environment settings", with focus back on the menu’s button', () => {
    expect(screen).toMatch(/onSettings=\{\(\) => \{\s*openSettings\(\);\s*setSettingsRequest\(/);
    const dialog = screen.slice(screen.indexOf('<EnvironmentSettingsDialog'));
    expect(attribute(dialog, 'openRequest')).toBe('settingsRequest');
    expect(attribute(dialog, 'returnFocusTo')).toBe('menuButton');
    expect(attribute(screen, 'triggerRef')).toBe('menuButton');
    // The dialog has no trigger of its own now: the menu's item is it.
    expect(dialog.slice(0, dialog.indexOf('/>'))).not.toContain('<Button');
    const settings = source('./environment-settings-screen.tsx');
    expect(settings).toMatch(
      /export function openSettings\(environment: string \| null = null\): void \{\s*openEnvironmentSettings\(window, \{ decoyExposed: isLeaveGuardDecoyExposed\(\), environment \}\);/,
    );
    // No link to a settings page is left on it.
    expect(screen).not.toContain('appPath.environmentSettings(');
  });

  it('opening on General, on the environment asked for, the moment a new request arrives', () => {
    const settings = source('./environment-settings-screen.tsx');
    // Compared with the request last seen, so only a new one opens it: one
    // already there when the dialog mounts was answered before.
    expect(settings).toContain(
      'const [seenRequest, setSeenRequest] = useState(openRequest ?? null);',
    );
    expect(settings).toMatch(
      /if \(\(openRequest \?\? null\) !== seenRequest\) \{\s*setSeenRequest\(openRequest \?\? null\);\s*if \(openRequest !== null && openRequest !== undefined\) \{\s*setSection\('general'\);\s*setSelected\(openRequest\.environment \?\? envSlug\);/,
    );
    // Each request a new object, numbered, so asking twice opens it twice.
    expect(screen).toMatch(
      /setSettingsRequest\(\(current\) => \(\{ id: \(current\?\.id \?\? 0\) \+ 1, environment: null \}\)\)/,
    );
    const multi = source('./multi-environment-screen.tsx');
    // Over several, on the environment chosen in the menu, which the address
    // names unless it is the dialog's own (the first shown).
    expect(multi).toMatch(
      /const environment = slug === first\?\.slug \? null : slug;\s*openSettings\(environment\);\s*setSettingsRequest\(\(current\) => \(\{ id: \(current\?\.id \?\? 0\) \+ 1, environment \}\)\);/,
    );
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
      handler.indexOf('[refreshProject, refreshSecrets, setExternalWrites, envSlug]'),
    );
    expect(body.length).toBeGreaterThan(0);
    // The heading, the production mark the table confirms by, the parent badge
    // and the export policy all come from the project: re-read in the
    // background, whose failure keeps the table and its staged edits.
    expect(screen).toMatch(/const \{ refresh: refreshProject \} = project;/);
    expect(body).toContain('void refreshProject();');
    // A new key retires every value the table holds open, as the page's own
    // rotation does; the key itself is re-read by the dialog, through `keys`.
    // Only this environment's key: another one's, changed from the dialog's
    // selector, says nothing about the values this table holds.
    expect(body).toMatch(
      /if \(change === 'key' && slug === envSlug\) \{\s*refreshSecrets\(\);\s*setExternalWrites\(\(current\) => current \+ 1\);/,
    );
    expect(body).not.toMatch(/\.reload\(\)/);
  });

  it('offering every environment of the project in the selector at its top', () => {
    const dialog = screen.slice(screen.indexOf('<EnvironmentSettingsDialog'));
    expect(attribute(dialog, 'environments')).toBe('project.data?.environments ?? []');
    const multi = source('./multi-environment-screen.tsx');
    const fromMulti = multi.slice(multi.indexOf('<EnvironmentSettingsDialog'));
    // Over several, it opens on the first shown, with the same selector.
    expect(attribute(fromMulti, 'envSlug')).toBe('first.slug');
    expect(attribute(fromMulti, 'environments')).toBe('environments');
    expect(attribute(fromMulti, 'onChanged')).toBe('settingsChanged');
  });
});

describe('the settings dialog’s environment selector', () => {
  const settings = source('./environment-settings-screen.tsx');

  it('moves the address to the environment chosen, in the same entry, keeping the section', () => {
    expect(settings).toMatch(
      /function switchTo\(slug: string\) \{\s*if \(slug === current\) return;\s*setSelected\(slug\);\s*showEnvironmentSettingsFor\(window, slug === envSlug \? null : slug, section \?\? shown\);/,
    );
    expect(settings).toContain('params?.get(ENVIRONMENT_SETTINGS_ENV_PARAM)');
  });

  it('reads another environment’s key through the same hook the page reads its own with', () => {
    expect(settings).toMatch(
      /function EnvironmentSettingsBodyReadingKey\([\s\S]*?const keys = useEnvironmentKeys\(\{/,
    );
    // The page's own reader is used for the page's own environment only.
    expect(settings).toMatch(
      /keys !== undefined && current === envSlug \? \(\s*<EnvironmentSettingsBody key=\{current\} \{\.\.\.body\} keys=\{keys\} \/>/,
    );
  });

  it('never hands the page another environment’s production mark', () => {
    expect(settings).toMatch(
      /const read = useCallback\(\s*\(environment: EnvironmentDetail\) => \{\s*onAnyEnvironmentRead\?\.\(current, environment\);\s*if \(current === envSlug\) onEnvironmentRead\(environment\);/,
    );
  });

  it('hands a page over several environments each one’s mark, under its own slug', () => {
    const multi = source('./multi-environment-screen.tsx');
    expect(multi).toContain('const productionMarks = useProductionMarks(project.data, listed);');
    expect(multi).toContain('const shown = productionMarks.marked;');
    expect(attribute(multi, 'onAnyEnvironmentRead')).toBe('productionMarks.settingsRead');
    // The columns, the badge and the table all go by the marked list.
    expect(multi).toContain('useEnvironmentColumns(orgId, projectId, shown)');
  });
});

describe('deleting the environment the project’s own address shows', () => {
  // That address stays mounted, and shows the project's default. The page,
  // not the card, says where the delete lands: `leaveDeletedEnvironment`
  // closes the settings before reading the project again, so Back never
  // reopens the danger section over the next default.
  it('leaves where to go to the page, which closes the settings, then reads the project', () => {
    const settings = source('./environment-settings-screen.tsx');
    expect(settings).toContain('deleted: onDeleted,');
    expect(attribute(settings.slice(settings.indexOf('<DeleteEnvironmentCard')), 'onDeleted')).toBe(
      'deleted',
    );
    const card = source('../../../components/projects/environment-settings-form.tsx');
    expect(card).toMatch(
      /if \(onDeleted !== undefined\) \{\s*onDeleted\(\);\s*return;\s*\}\s*router\.push\(appPath\.project\(orgId, projectId\)\);/,
    );
    const screen = source('./environment-screen.tsx');
    expect(attribute(screen.slice(screen.indexOf('<EnvironmentSettingsDialog')), 'onDeleted')).toBe(
      'onEnvironmentDeleted',
    );
    expect(screen).toMatch(/onEnvironmentDeleted=\{environmentDeleted\}/);
    expect(screen).toMatch(
      /function environmentDeleted\(slug: string\) \{\s*const multi = view\?\.mode === 'multi';\s*if \(!multi && slug === currentSlug\) \{\s*leaveDeletedEnvironment\(window, \{\s*atProjectAddress,\s*projectHref,/,
    );
    // Any other environment, from the selector or one of several shown: the
    // settings close and the project is read again.
    expect(screen).toMatch(/closeEnvironmentSettings\(window\);\s*void project\.refresh\(\);\s*\}/);
    const multi = source('./multi-environment-screen.tsx');
    expect(attribute(multi.slice(multi.indexOf('<EnvironmentSettingsDialog')), 'onDeleted')).toBe(
      'onEnvironmentDeleted',
    );
    // And the page keys its table on the environment it shows, so the next
    // default starts clean.
    expect(screen).toMatch(/<SingleEnvironmentView[\s\S]*?key=\{currentSlug\}/);
  });
});

describe('the environment the project’s own address shows, on an open page', () => {
  // `projectAddressEnvironment` is tested on its own. This pins the screen
  // holding what it returns, and asking it with the two things that hold a
  // deleted environment on screen: its settings open, and unsaved work.
  const screen = source('./environment-screen.tsx');

  it('is held in state, and adjusted only as the rule says', () => {
    expect(screen).toMatch(
      /const \[addressShows, setAddressShows\] = useState<string \| null>\(null\);/,
    );
    expect(screen).toMatch(
      /projectAddressEnvironment\(\{ environments, shown: addressShows, settingsOpen, unsavedWork \}\)/,
    );
    expect(screen).toMatch(
      /const unsavedWork = useSyncExternalStore\(subscribeLeaveGuard, isLeaveGuardArmed, \(\) => false\);/,
    );
    expect(screen).toMatch(
      /const settingsOpen = searchParams\?\.get\(ENVIRONMENT_SETTINGS_PARAM\) != null;/,
    );
    // Never worked out afresh from a re-read of the project.
    expect(screen).not.toMatch(/defaultEnvironment\(/);
  });

  it('says why a deleted one is still on screen while its unsaved changes are kept', () => {
    expect(screen).toMatch(/if \(shownIsGone && unsavedWork && currentSlug !== null\) \{/);
    expect(screen).toContain('title="This environment has been deleted"');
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
    // The items, built once: for the Manage button, and for the environment
    // page's Settings menu.
    const menu = text.slice(text.indexOf('const manage = hasItems ? ('), text.indexOf(') : null;'));

    const rename = menu.indexOf('Rename project…');
    const description = menu.indexOf('Edit description…');
    expect(rename).toBeGreaterThan(-1);
    expect(description).toBeGreaterThan(rename);
    // Delete project is apart, so a menu can put it last.
    expect(menu).not.toContain('Delete project…');
    expect(text.slice(text.indexOf('const remove = canDelete ? ('))).toMatch(
      /^const remove = canDelete \? \(\s*<DropdownMenuItem destructive onSelect=\{\(\) => setDeleting\(true\)\}>\s*Delete project…/,
    );

    const between = menu.slice(rename, description + 'Edit description…'.length);
    expect(between).not.toContain('DropdownMenuSeparator');
    // Gated on its own flag, and opening its own dialog.
    expect(between).toMatch(
      /\{canEditDescription \? \(\s*<DropdownMenuItem onSelect=\{\(\) => setEditingDescription\(true\)\}>\s*Edit description…/,
    );
    // And handed to a screen's own menu where it takes them.
    expect(text).toMatch(
      /\{children !== undefined \? \(\s*children\(hasItems \? \{ manage, remove \} : null\)/,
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
    const menu = text.slice(text.indexOf('const manage = hasItems ? ('), text.indexOf(') : null;'));
    expect(menu.indexOf('{project.description}')).toBeGreaterThan(-1);
    expect(menu.indexOf('{project.description}')).toBeLessThan(menu.indexOf('Members…'));
    const screen = source('./project-screen.tsx');
    expect(attribute(screen, 'description')).toBe('project.project.description ?? undefined');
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
    expect(attribute(multi, 'actions')).toContain('settingsMenu');
    expect(attribute(multi, 'actions')).not.toContain('switcher');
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

describe('the Compare button stays removed', () => {
  // Which environments are stacked is the switcher's: "All", Shift+click and
  // Shift+Enter, written in the address. Nothing asks to "compare".
  it('from the switcher, the screens and the single table', () => {
    const files = [
      '../../../components/projects/environment-switcher.tsx',
      './environment-screen.tsx',
      './multi-environment-screen.tsx',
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
        'useComparedSecrets',
        'Stop comparing',
        'CompareMenu',
        'CompareLegend',
        '>Compare<',
      ]) {
        expect(text, `${file} still mentions ${marker}`).not.toContain(marker);
      }
    }
  });

  it('and the old compare reader, which skipped the encryption-mode check, is not restored', () => {
    // The old Compare opened each environment's key with `comparedIo`, which
    // believed whatever mode the server answered. Every environment stacked
    // now is read by `use-environment-columns.ts` through
    // `readEnvironmentKeyState`, whose pin check refuses a downgrade.
    expect(
      existsSync(new URL('../../../components/secrets/use-compared-secrets.ts', import.meta.url)),
    ).toBe(false);
    const hook = source('../../../components/secrets/use-environment-columns.ts');
    expect(hook).toMatch(/readEnvironmentKeyState\(target, vault, signal\)/);
    expect(hook).not.toMatch(
      /fetchEnvironmentKeys|openEnvironmentKeys|serverSecretIo|clientSecretIo/,
    );
    const keys = source('../../../components/envkeys/use-environment-keys.ts');
    expect(keys).toMatch(/const admitted = await admitEncryptionMode\(/);
    expect(keys).toMatch(
      /if \(!admitted\) return \{ status: 'unavailable', keys, reason: 'downgraded' \};/,
    );
  });

  it('while its look is back: the compared value, extended, on every stacked line', () => {
    const line = source('../../../components/secrets/compared-value.tsx');
    expect(line).toContain('export function ComparedValue(');
    // Each line's IO is its environment's, from the columns, never one of its own making.
    expect(line).toMatch(
      /column\.io\.reveal\(\{ id: secret\.id, name: secretName, version: secret\.version \}\)/,
    );
    expect(line).not.toMatch(
      /fetchEnvironmentKeys|openEnvironmentKeys|serverSecretIo|clientSecretIo/,
    );
    const table = source('../../../components/secrets/stacked-secret-table.tsx');
    expect(table).toContain('<ComparedValue');
    expect(table).toContain('<StackedRow');
  });
});

describe('the column grid and the rows of several are gone', () => {
  // Several environments are the single table, with every environment's value
  // stacked under each key (`stacked-secret-table.tsx`).
  it('down to their files', () => {
    for (const file of [
      '../../../components/secrets/environment-grid.tsx',
      '../../../components/secrets/environment-grid-cell.tsx',
      '../../../components/secrets/environment-grid-model.ts',
      '../../../components/secrets/environment-rows.tsx',
      '../../../components/secrets/environment-line.tsx',
      '../../../components/secrets/environment-rows-model.ts',
    ]) {
      expect(existsSync(new URL(file, import.meta.url)), file).toBe(false);
    }
  });

  it('and from the screen that drew them', () => {
    const multi = source('./multi-environment-screen.tsx');
    expect(multi).toContain('<StackedSecretTable');
    for (const marker of [
      'EnvironmentGrid',
      'EnvironmentRows',
      'ColumnHeading',
      'One column per environment',
      'Environments shown',
    ]) {
      expect(multi).not.toContain(marker);
    }
  });
});

describe('how to show several environments together', () => {
  it('is said at the foot of the page, not in the switcher’s menu', () => {
    const switcher = source('../../../components/projects/environment-switcher.tsx');
    expect(switcher).not.toContain('Or Shift+click a capsule.');
    expect(switcher).toContain('<DropdownMenuLabel>Show together</DropdownMenuLabel>');
    const screen = source('./environment-screen.tsx');
    // After the body, in the page's small muted print.
    expect(screen.indexOf('data-hint="show-together"')).toBeGreaterThan(screen.indexOf('{body}\n'));
  });
});

describe('the first personal override is set from the environment’s menu', () => {
  // The card is drawn only once there is an override in it, so the way to the
  // first one is the Settings menu's Changes group, opening the dialog the
  // card owns.
  const screen = source('./environment-screen.tsx');
  const menus = source('./environment-menus.tsx');

  it('offered in every end-to-end encrypted environment', () => {
    expect(screen).toMatch(/const offersOverride = keyFacts\?\.encryptionMode === 'e2ee';/);
    expect(attribute(screen, 'offersOverride')).toBe('offersOverride');
    expect(attribute(screen, 'onOverride')).toBe("() => setOverrideFor('')");
    // Behind the plan's lock: a plan without personal overrides draws the item
    // locked rather than opening a dialog that ends in a refusal.
    expect(menus).toMatch(/override=\{offersOverride\}/);
    expect(menus).toMatch(/override: onOverride,/);
    expect(menus).toMatch(
      /\{override \? \([\s\S]*?<LockedMenuItem lock=\{overrideLock\} onSelect=\{\(\) => onAct\('override'\)\}>[\s\S]*?Set a personal override…/,
    );
    expect(menus).toMatch(/const overrideLock = usePlanFeature\('personalOverrides'\);/);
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

describe('the stacked view, where a static render cannot see', () => {
  const table = source('../../../components/secrets/stacked-secret-table.tsx');
  const line = source('../../../components/secrets/compared-value.tsx');
  const dialogs = source('../../../components/secrets/across-dialogs.tsx');
  const multi = source('./multi-environment-screen.tsx');
  const field = source('../../../components/secrets/value-field.tsx');

  it('forgets the "Reveal all" snapshot when it masks, by hand, on the clock or on a hidden tab', () => {
    // One way to mask, and it forgets.
    expect(table).toMatch(
      /const maskAll = useCallback\(\(\) => \{\s*setRevealedAll\(false\);\s*setHoverMode\(false\);\s*setHovered\(new Set\(\)\);\s*forgetValues\(\);/,
    );
    expect(table).toMatch(/if \(anythingShown\) \{\s*maskAll\(\);\s*return;/);
    expect(table).toMatch(
      /const maskAt = setTimeout\(\s*maskAll,\s*msUntilMasked\(snapshotSince\.current, Date\.now\(\), REVEAL_DURATION_MS\),\s*\);/,
    );
    expect(table).toMatch(/if \(document\.visibilityState === 'hidden'\) maskAll\(\);/);
  });

  it('holds a hard window on the snapshot: from its pull, never restarted by the pointer', () => {
    expect(table).toMatch(/snapshotSince\.current \?\?= Date\.now\(\);/);
    expect(table).toMatch(/startSnapshotClock\(\);\s*setRevealedAll\(true\);\s*loadValues\(\);/);
    expect(table).toMatch(
      /startSnapshotClock\(\);\s*setHovered\(new Set\(\)\);\s*setHoverMode\(true\);/,
    );
    expect(table).toMatch(
      /forgetValues\(\);\s*snapshotSince\.current = null;\s*\}, \[forgetValues\]\);/,
    );
    const effect = table.slice(table.indexOf('const maskAt = setTimeout('));
    expect(effect.slice(0, effect.indexOf('\n  }, ['))).not.toContain('hovered');
    expect(effect).toMatch(/^[\s\S]*?\}, \[revealedAll, hoverMode, maskAll\]\);/);
    expect(table.match(/setTimeout\(/g)).toHaveLength(1);
  });

  it('keeps no environment, and so no snapshot, in a dialog’s state: only its slug', () => {
    expect(table).toMatch(/useState<\{ slug: string; secret: SecretSummary \} \| null>\(null\);/);
    expect(table).toMatch(/useState<\{ slug: string; name: string \} \| null>\(null\);/);
    expect(table).toMatch(/fromSlug: string;\s*secret: SecretSummary;\s*to: EnvironmentTarget;/);
    for (const held of [/column: EnvironmentColumn;\s*secret/, /from: EnvironmentColumn;/]) {
      expect(table).not.toMatch(held);
    }
    expect(table).toContain('const column = bySlug.get(history.slug)!;');
    expect(table).toContain('environment={bySlug.get(deletingLine.slug)!}');
    expect(table).toContain('const from = bySlug.get(fromSlug);');
  });

  it('re-reads every environment it writes to fresh, dropping its snapshot, through one door', () => {
    // The screen's `wrote`: the listing re-read and the snapshot forgotten.
    expect(multi).toMatch(
      /const wrote = useCallback\(\s*\(slugs: readonly string\[\]\) => \{\s*reloadFresh\(slugs\);/,
    );
    expect(attribute(multi.slice(multi.indexOf('<StackedSecretTable')), 'onWrote')).toBe('wrote');
    // The table never re-reads on its own except a failed listing's Retry.
    expect(table).not.toMatch(/reloadFresh\(/);
    const rename = table.slice(table.indexOf('await renameInEach('));
    expect(rename.slice(0, rename.indexOf('return outcomes;'))).toContain('onWrote(done)');
    // And a write drops the lines hover brought up in that environment.
    expect(table).toMatch(
      /if \(changed\.length > 0\) setHovered\(\(current\) => withoutEnvironments\(current, changed\)\);/,
    );
  });

  it('refuses the whole rename while any holder has a problem', () => {
    expect(dialogs).toMatch(
      /const refused = problems !== null && !renameRunnable\(problems, holders\.length\);/,
    );
    expect(dialogs).toMatch(/const canRun =[\s\S]*?!refused;/);
  });

  it('names the environments a rename, a delete or a bulk delete did not check, in its report', () => {
    expect(
      table.match(
        /summarizeAcross\(\s*(?:DELETED|RENAMED),[^;]*?uncertain\.map\(\(column\) => column\.name\)/g,
      ),
    ).toHaveLength(2);
    expect(table).toMatch(
      /summarizeBulkDelete\(\s*outcomes,\s*bulkPlan\.uncertain\.map\(\(column\) => column\.name\),\s*bulkPlan\.unread\.map\(\(column\) => column\.name\),?\s*\)/,
    );
    expect(dialogs).toContain('title="May also hold it, not included"');
  });

  it('names the environments it could not read as not acted on, in the dialog and the report', () => {
    // A ticked environment whose read failed, or that is still loading, never
    // drops out of an act unannounced.
    expect(
      table.match(
        /summarizeAcross\(\s*(?:DELETED|RENAMED),[^;]*?uncertain\.map\(\(column\) => column\.name\),\s*unread\.map\(\(column\) => column\.name\)/g,
      ),
    ).toHaveLength(2);
    expect(table.match(/unread=\{unread\}/g)).toHaveLength(2);
    expect(table).toContain('unread={bulkPlan.unread}');
    expect(dialogs).toContain('title="Not included, could not be read"');
    // Its box in the selection bar is drawn empty and closed, never ticked.
    expect(table).toContain('checked={readable && bulkChosen.has(column.slug)}');
  });

  it('asks for the name typed to delete from production, from a line, a row or a selection', () => {
    expect(dialogs).toMatch(/strength="production"\s*confirmPhrase=\{name\}/);
    expect(dialogs).toMatch(
      /const phraseOk = !production \|\| mode !== 'delete' \|\| typed === name;/,
    );
    expect(dialogs).toMatch(/\(phrase === null \|\| typed === phrase\)/);
  });

  it('holds a note in production for the confirmation, and counts a note being typed', () => {
    expect(line).toMatch(
      /if \(!column\.isProduction && !needsServerDisclosure\(serverMode, disclosureKey\)\) \{\s*return writeNote\(next\);\s*\}/,
    );
    expect(line).toMatch(/title=\{`Save the note on \$\{secretName\} in \$\{column\.name\}\?`\}/);
    expect(line).toMatch(/const dirty = valueDirty \|\| noteDirty;/);
    expect(line).toMatch(/onNoteDirtyChange=\{setNoteDirty\}/);
    expect(field).toMatch(
      /const noteDirty = editingNote && draft\.trim\(\) !== \(note \?\? ''\)\.trim\(\);/,
    );
  });

  it('holds a note in a server-encrypted environment for the disclosure', () => {
    const dialog = line.slice(line.indexOf('{pendingNote !== null ? ('));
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

  it('confirms a line’s value write into production or a server-encrypted environment first', () => {
    expect(line).toMatch(
      /if \(column\.isProduction \|\| needsServerDisclosure\(serverMode, disclosureKey\)\) \{\s*setConfirming\(true\);/,
    );
    expect(line).toMatch(/serverReadable=\{serverMode \? \[column\.name\] : \[\]\}/);
    // And acknowledges the disclosure only once the write has landed.
    expect(line).toMatch(
      /await write\(\);[\s\S]{0,200}?if \(serverMode\) acknowledgeServerWrite\(disclosureKey\);/,
    );
  });

  it('confirms a type change in production first', () => {
    expect(line).toMatch(/if \(column\.isProduction\) \{\s*setConfirmingType\(next\);\s*return;/);
    expect(line).toMatch(/title=\{`Change the type of \$\{secretName\} in \$\{column\.name\}\?`\}/);
  });

  it('confirms new keys that reach production or a server-encrypted environment first', () => {
    expect(table).toMatch(/if \(createDisclosure\(draftWriteTargets\(\)\)\.confirm\) \{/);
    expect(table).toMatch(/serverReadable=\{disclosure\.serverReadable\}/);
    expect(table).toMatch(
      /if \(isServerReadable\(column\.io\)\) \{\s*acknowledgeServerWrite\(disclosureKey\(column\.slug\)\);/,
    );
  });

  it('copies only fresh, through the audited reveal, and never from end-to-end into server', () => {
    expect(table).toMatch(
      /await copyValueBetween\(\{ from, to: target, secret, policy, confirmCrossesProtection \}\);/,
    );
    expect(table).toMatch(/copyTargets\(column, name, columns, permissions, planLockFor\)/);
    const rules = source('../../../components/secrets/across-environments.ts');
    expect(rules).toMatch(
      /if \(!copyAllowed\(from\.io, to\.io\)\) throw refusal\(COPY_TO_SERVER_REFUSAL\);\s*const plaintext = await from\.io\.reveal\(/,
    );
  });

  it('retries a link to production with the confirmation only after the warning, in lines, new keys and copies', () => {
    expect(line).toMatch(/confirmCrossesProtection: confirmCrossing,/);
    expect(line).toMatch(/const crossing = confirmCrossing \? null : crossingMessage\(cause\);/);
    expect(table).toMatch(/setCopying\(\{ \.\.\.copying, confirmCrossing: true \}\);/);
    const staged = source('../../../components/secrets/staged-changes.ts');
    expect(staged).toMatch(
      /\.\.\.\(draft\.confirmCrossing === true \? \{ confirmCrossesProtection: true \} : \{\}\),/,
    );
    expect(staged).toMatch(
      /\.\.\.\(confirmedThere \? \{ confirmCrossesProtection: true \} : \{\}\),/,
    );
    expect(staged).toMatch(
      /if \(warning !== null && !confirmedThere\) \{\s*failedIn\[target\.slug\] = `\$\{warning\} \$\{CONFIRM_CROSSING_HINT\}`;\s*crossingWarnedIn\[target\.slug\] = true;/,
    );
  });

  it('writes new keys to an environment held from the first new row, never one that moved under them', () => {
    expect(table).toMatch(/const \[homeSlug, setHomeSlug\] = useState<string \| null>\(null\);/);
    expect(table).toMatch(/if \(homeSlug === null\) setHomeSlug\(home\.slug\);/);
    expect(table).toMatch(
      /const home = homeSlug === null \? draftCandidate : \(bySlug\.get\(homeSlug\) \?\? null\);/,
    );
  });

  it('renames a key typed into its own field by the rename-across rules, and no others', () => {
    // One rule for the field and the confirmation: every holder checked, a
    // locked one included, the production naming rule and templates with it.
    // An environment that could not be read, whose kept listing holds the key,
    // stops it too, rather than being left under the old name.
    expect(table).toMatch(
      /function renameCheck\(from: string, to: string\) \{\s*const \{ holders, unread \} = rowActTargets\(columns, from\);\s*const stale = unreadHolders\(unread, from\);[\s\S]*?problems: renameProblems\(\{[\s\S]*?\.\.\.stale\.map\(\(column\) => \(\{ \.\.\.column, blocked: UNREAD_RENAME_BLOCK \}\)\),[\s\S]*?policy,\s*\}\),/,
    );
    expect(table).toContain(
      'const check = draftName === name ? null : renameCheck(name, draftName);',
    );
    expect(table).toContain('inlineRenameProblem(check.problems, check.everyHolder)');
    // Enter opens the confirmation on the name typed, which lists the
    // environments it cannot vouch for and refuses the whole rename on any
    // problem; only a rename that reached every holder clears the field.
    expect(table).toContain('onRename={() => setRenamingRow({ name, to: draftName })}');
    const dialog = table.slice(table.indexOf('<AcrossDialog\n                key={`rename:'));
    expect(attribute(dialog, 'initialTo')).toBe('renamingRow.to');
    expect(attribute(dialog, 'uncertain')).toBe('uncertain');
    expect(attribute(dialog, 'unread')).toBe('unread');
    expect(attribute(dialog, 'problems')).toBe('(to) => renameCheck(from, to).problems');
    expect(dialog).toContain('if (allSucceeded(outcomes)) typeName(from, from);');
  });

  it('drops a typed name for a key a delete took off the page, from a line, a row or a selection', () => {
    // Otherwise the typed name holds a row with nothing left to rename on
    // screen, and the unsaved-changes guard armed, for good.
    expect(table).toMatch(
      /async function deleteFromLine\(slug: string, name: string\) \{[\s\S]*?forgetRenamesOfDeleted\(\[\{ slug, names: \[name\] \}\], \[name\]\);/,
    );
    expect(table).toMatch(
      /forgetRenamesOfDeleted\(\s*done\.map\(\(slug\) => \(\{ slug, names: \[deletingRow\] \}\)\),\s*\[deletingRow\],\s*\);/,
    );
    expect(table).toMatch(
      /forgetRenamesOfDeleted\(\s*outcomes\.map\(\(outcome\) => \(\{ slug: outcome\.slug, names: outcome\.deleted \}\)\),\s*outcomes\.flatMap\(\(outcome\) => outcome\.deleted\),\s*\);/,
    );
    expect(table).toMatch(
      /const gone = namesNoLongerHeld\(columns, names, deleted\);\s*if \(gone\.length > 0\) setRenames\(\(current\) => withoutRenames\(current, gone\)\);/,
    );
  });

  it('moves new rows whose first environment left the page, or drops them and says so', () => {
    // Never a save bar counting rows that are drawn nowhere and saving nothing.
    expect(table).toMatch(
      /if \(homeSlug !== null && !bySlug\.has\(homeSlug\) && staged\.drafts\.length > 0 && !staged\.saving\) \{\s*if \(draftCandidate !== null\) \{\s*staged\.rehomeDrafts\(homeSlug, draftCandidate\.slug\);\s*setHomeSlug\(draftCandidate\.slug\);\s*\} else \{[\s\S]*?staged\.discardAll\(\);\s*setHomeSlug\(null\);/,
    );
    expect(table).toContain('{discardedDrafts !== null ? (');
  });

  it('holds a line back from writing an emptied value, or a template retype with nothing read', () => {
    expect(line).toContain(
      'return lineWriteRefusal({ stored: secret, seeded, draft, baseline, pendingType });',
    );
    // Asked before the confirmation opens, and again at the write itself.
    expect(line).toMatch(/function commit\(\) \{[\s\S]*?if \(refusalNow\(\) !== null\) return;/);
    expect(line).toMatch(
      /async function write\(\) \{[\s\S]*?const refused = refusalNow\(\);\s*if \(refused !== null\) throw refusal\(refused\);\s*setSaving\(true\);/,
    );
    // A failed seed leaves the editor unseeded; only a reveal that landed seeds it.
    expect(line).toContain('setSeeded(known !== undefined);');
    expect(line).toMatch(/setBaseline\(plaintext\);\s*setSeeded\(true\);/);
    expect(attribute(line, 'refusal')).toBe('shownRefusal');
  });

  it('draws the single table’s selection bar, save bar and toolbar, not copies of them', () => {
    const single = source('../../../components/secrets/secret-table.tsx');
    const selection =
      'border-line bg-canvas-inset flex flex-wrap items-center gap-3 rounded-lg border px-3.5 py-2.5';
    expect(single).toContain(selection);
    expect(table).toContain(selection);
    // The same components, exported from the single table.
    expect(single).toMatch(/export function SaveBar\(/);
    expect(single).toMatch(/export function Toolbar\(/);
    expect(table).toContain('<SaveBar');
    expect(table).toContain('<Toolbar');
  });

  it('arms the leave guard for a line or a new key holding typed work, so taking an environment off asks', () => {
    expect(table).toMatch(
      /const unsaved = dirtyLines\.size \+ renames\.size \+ staged\.pendingCount;/,
    );
    expect(attribute(table.slice(table.indexOf('<UnsavedChangesGuard')), 'when')).toBe(
      'unsaved > 0',
    );
    expect(line).toMatch(
      /reportDirty\.current\(dirty\);\s*return \(\) => reportDirty\.current\(false\);/,
    );
    // The filter keeps a row holding typed work on screen, so a keystroke in
    // it cannot unmount the editor and the work with it.
    expect(table).toContain('stackedRows(columns, query, dirtyNames)');
  });

  it('opens each environment’s acts from the Changes menu with that environment’s key, read through the page’s door', () => {
    expect(multi).toMatch(
      /const keys = useEnvironmentKeys\(\{ orgId, projectId, envSlug: environment\.slug \}\);/,
    );
    expect(multi).toContain('<PromoteDialog');
    expect(multi).toContain('<RestorePointDialog');
    expect(multi).toContain('<OverridesCard');
    // Promotion and restore, only where the key is open here.
    expect(source('./environment-menus.tsx')).toMatch(
      /const inBulk = canAct && ioMode\(slug\) === 'e2ee';/,
    );
    // Import and export, each environment's own dialog with its key as the
    // stacked view read it.
    expect(multi).toMatch(/<ImportDialog[\s\S]*?io=\{column\.io\}/);
    expect(multi).toMatch(/<ExportDialog[\s\S]*?io=\{column\.io\}/);
  });
});

/*
 * "Reveal on hover", in both views. `hover-reveal.test.ts` tests the rules and
 * what arming reads; this pins that each view runs on them: arming is the one
 * audited pull per environment "Reveal all" makes, and arriving on a line or a
 * row calls nothing that reads.
 */
describe('reveal on hover in the single environment’s table', () => {
  const table = source('../../../components/secrets/secret-table.tsx');
  const row = source('../../../components/secrets/secret-row.tsx');

  it('turns the mode on with the one decryption "Reveal all" uses, showing nothing yet', () => {
    expect(table).toMatch(/setHoverReveal\(true\);\s*revealAll\.load\(\);/);
    const reveal = source('../../../components/secrets/use-reveal-all.ts');
    // `load` is the pull, made once and shared, with nothing put on screen.
    expect(reveal).toMatch(/const load = useCallback\(\(\) => request\(false\), \[request\]\);/);
    expect(reveal).toMatch(/io\.pull\(\{ signal: controller\.signal \}\)/);
  });

  it('brings a row up on the pointer or the focus, reading nothing', () => {
    const handler = table.slice(table.indexOf('onHoverChange: (hovering: boolean) => {'));
    const body = handler.slice(0, handler.indexOf('},'));
    expect(body).toContain('setHoverRevealed((current) => withHovered(current, secret.name));');
    expect(body).not.toMatch(/reveal\(|pull\(|load\(|api\./);
    expect(row).toMatch(/onMouseEnter: \(\) => onHoverChange\(true\),/);
    expect(row).toMatch(/onFocus: \(\) => onHoverChange\(true\),/);
  });

  it('shows a row by the shared rule, and offers the mode on Shift+H', () => {
    expect(table).toMatch(/return shownOnHover\(\{/);
    expect(table).toContain("useGlobalShortcut('shift:KeyH'");
    expect(table).toContain('Reveal on hover');
  });

  it('masks what hover brought up on the window, a hidden tab, Hide all and any write', () => {
    expect(table).toMatch(
      /setTimeout\(\(\) => setHoverRevealed\(new Set\(\)\), REVEAL_DURATION_MS\)/,
    );
    expect(table).toMatch(
      /if \(document\.visibilityState === 'hidden'\) setHoverRevealed\(new Set\(\)\);/,
    );
    expect(table).toMatch(
      /function hideAll\(\) \{\s*revealAll\.hide\(\);\s*setHoverRevealed\(new Set\(\)\);/,
    );
    const forget = table.slice(table.indexOf('function forgetDecrypted()'));
    expect(forget.slice(0, forget.indexOf('\n  }\n'))).toContain('setHoverRevealed(new Set());');
  });
});

describe('reveal on hover in the stacked view', () => {
  const table = source('../../../components/secrets/stacked-secret-table.tsx');
  const line = source('../../../components/secrets/compared-value.tsx');

  it('turns the mode on with the same pulls "Reveal all" makes, one per environment', () => {
    const toggle = table.slice(table.indexOf('function toggleHover()'));
    const body = toggle.slice(0, toggle.indexOf('\n  }\n'));
    expect(body).toMatch(/setHoverMode\(true\);[\s\S]*?loadValues\(\);/);
    const hook = source('../../../components/secrets/use-environment-columns.ts');
    expect(hook).toMatch(/for \(const slug of columnsToPull\(entries, pulls\.current\)\)/);
    expect(hook).toMatch(/\.pull\(\{ signal: controller\.signal \}\)/);
  });

  it('brings up the line the pointer or the focus arrives on, reading nothing', () => {
    expect(table).toMatch(
      /onArrive: \(\) =>\s*setHovered\(\(current\) =>\s*withHovered\(current, lineKey\(column\.slug, name\)\),?\s*\),/,
    );
    // Reported only while the mode can show something.
    expect(table).toMatch(/\{\.\.\.\(hoverArmed\s*\?\s*\{/);
    expect(line).toMatch(/\{ onMouseEnter: onArrive, onFocus: onArrive \}/);
  });

  it('masks and forgets on its window, a hidden tab and Hide all', () => {
    expect(table).toMatch(
      /msUntilMasked\(snapshotSince\.current, Date\.now\(\), REVEAL_DURATION_MS\)/,
    );
    expect(table).toMatch(/if \(document\.visibilityState === 'hidden'\) maskAll\(\);/);
    expect(table).toMatch(
      /if \(revealedAllNow\.current\) return;\s*forgetValues\(\);\s*snapshotSince\.current = null;/,
    );
  });

  it('offers the mode on Shift+H, beside Reveal all, in the single table’s toolbar', () => {
    expect(table).toContain("useGlobalShortcut('shift:KeyH'");
    expect(table).toContain('<Toolbar');
    expect(attribute(table, 'onToggleHoverReveal')).toBe('toggleHover');
  });
});

describe('a JSON value’s formatted view in the editor', () => {
  // `json-view.test.ts` tests the formatting and the box; this pins the
  // editor's use of them, which only typing into it would show.
  const field = source('../../../components/secrets/value-field.tsx');

  it('hands the editor’s caller the value the formatted text means, never the text itself', () => {
    expect(field).toMatch(
      /function changeJsonView\(text: string\) \{[\s\S]*?onDraftChange\(jsonEditToDraft\(jsonView\.source, text\)\);/,
    );
    // And reopens the view on a draft that changed under it, so the two agree.
    expect(field).toMatch(
      /jsonEditToDraft\(jsonView\.source, jsonView\.text\) !== draft\)[\s\S]*?setJsonView\(\{ source: draft, text: prettyJson\(draft\) \?\? draft \}\);/,
    );
  });

  it('goes when the value it formats is masked, and reveals through the eye’s own read', () => {
    expect(field).toMatch(
      /if \(jsonOpen && !editing && displayed === null\) setJsonOpen\(false\);/,
    );
    expect(field).toMatch(/if \(!editing && displayed === null && !\(await reveal\(\)\)\) return;/);
  });

  it('lets Enter type a line break in the formatted editor, and saves on Ctrl or Cmd+Enter', () => {
    expect(field).toMatch(
      /const formattedEnter = jsonView !== null && !\(event\.metaKey \|\| event\.ctrlKey\);/,
    );
  });
});

describe('opening a project', () => {
  // `environment-views.test.ts` renders the project's own address; this pins
  // that nothing on the way there moves to another one, and that nothing about
  // which environment it shows is kept in the browser.
  it('draws the default environment at the project’s address, moving nowhere', () => {
    const page = source('../app/[orgId]/[projectId]/page.tsx');
    expect(page).toMatch(/<EnvironmentScreen[\s\S]*?envSlug=\{null\}/);
    const screen = source('./environment-screen.tsx');
    expect(screen).toMatch(
      /const currentSlug =\s*envSlug \?\? \(fromProjectAddress !== null \? fromProjectAddress\.slug : addressShows\);/,
    );
    const projectScreen = source('./project-screen.tsx');
    for (const text of [screen, projectScreen]) {
      expect(text).not.toMatch(/landingEnvironment|rememberEnvironment|rememberedEnvironment/);
    }
    expect(projectScreen).not.toMatch(/router\.(replace|push)|useRouter/);
  });

  it('keeps nothing about it in the browser', () => {
    const view = source('../../../components/projects/environment-view.ts');
    expect(view).not.toMatch(/localStorage|sessionStorage|xecret\.environments/);
    expect(view).toMatch(/export const DEFAULT_ENVIRONMENT_SLUG = 'development';/);
  });
});
