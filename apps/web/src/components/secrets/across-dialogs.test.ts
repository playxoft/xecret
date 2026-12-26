import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/**
 * The confirmations of the stacked view's acts: deleting from one
 * environment's line, renaming or deleting a key in every environment that
 * holds it, and deleting the selected keys from the environments chosen in
 * the selection bar.
 *
 * Rendered to static markup with the dialogs drawn in place rather than into
 * Radix's portal, which a server render never reaches. What is pinned is what
 * the person reads before anything happens: every environment the act
 * reaches, the ones it cannot vouch for, and production's typed confirmation.
 */

type Props = Record<string, unknown> & { children?: ReactNode };

const drawn = vi.hoisted(() => ({ confirms: [] as Props[] }));

vi.mock('@/components/ui', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/ui')>();
  const { createElement: h } = await import('react');
  return {
    ...real,
    // The real root, so the title and description find it; the content in
    // place rather than in a portal, so a server render draws it.
    DialogContent: ({ children }: Props) => h('div', { 'data-dialog-content': '' }, children),
    ConfirmDialog: (props: Props) => {
      drawn.confirms.push(props);
      return h('div', { 'data-confirm': String(props.title) });
    },
  };
});

const { AcrossDialog, BulkDeleteAcrossDialog, DeleteFromOneDialog } =
  await import('./across-dialogs');

/** Static markup, with the empty comments React puts between adjacent text nodes taken out. */
function markup(element: Parameters<typeof renderToStaticMarkup>[0]): string {
  return renderToStaticMarkup(element).replaceAll('<!-- -->', '');
}

/** The opening tag of the button labelled `label`. */
function button(html: string, label: string): string {
  const at = html.indexOf(`>${label}<`);
  expect(at, `a button labelled ${label}`).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<button', at);
  return html.slice(start, html.indexOf('>', start) + 1);
}

const development = { slug: 'development', name: 'Development', isProduction: false };
const staging = { slug: 'staging', name: 'Staging', isProduction: false };
const production = { slug: 'production', name: 'Production', isProduction: true };

describe('deleting a key from one environment’s line', () => {
  it('asks for the key’s name typed in production, as the single table does', () => {
    drawn.confirms.length = 0;
    renderToStaticMarkup(
      createElement(DeleteFromOneDialog, {
        name: 'API_KEY',
        environment: production,
        onOpenChange: () => {},
        onConfirm: async () => {},
      }),
    );
    expect(drawn.confirms[0]).toMatchObject({
      strength: 'production',
      confirmPhrase: 'API_KEY',
      title: 'Delete API_KEY from Production?',
      confirmLabel: 'Delete from Production',
    });
  });

  it('asks plainly elsewhere, naming the environment that loses it', () => {
    drawn.confirms.length = 0;
    renderToStaticMarkup(
      createElement(DeleteFromOneDialog, {
        name: 'API_KEY',
        environment: staging,
        onOpenChange: () => {},
        onConfirm: async () => {},
      }),
    );
    expect(drawn.confirms[0]?.strength).toBeUndefined();
    expect(drawn.confirms[0]?.confirmPhrase).toBeUndefined();
    expect(String(drawn.confirms[0]?.description)).toMatch(/^Only Staging loses it\./);
  });
});

describe('a key deleted or renamed in every environment that holds it', () => {
  it('lists each environment, and those it cannot vouch for, before anything happens', () => {
    const html = markup(
      createElement(AcrossDialog, {
        mode: 'delete',
        name: 'API_KEY',
        holders: [development, production],
        uncertain: [staging],
        problems: null,
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toContain('Delete API_KEY from 2 environments?');
    expect(html).toContain('>Development<');
    expect(html).toContain('>Production<');
    expect(html).toContain('May also hold it, not included');
    expect(html).toContain('Staging has more keys than were read here');
    // Production asks for the key's name typed.
    expect(html).toContain('Type <span class="text-fg font-mono font-semibold">API_KEY</span>');
    expect(button(html, 'Delete from 2 environments')).toContain('disabled=""');
  });

  it('refuses the whole rename while any holder has a problem, saying which', () => {
    const html = markup(
      createElement(AcrossDialog, {
        mode: 'rename',
        name: 'OLD',
        holders: [development, staging],
        uncertain: [],
        problems: () => ({ name: null, bySlug: { staging: 'Staging already has NEW.' } }),
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toContain('Stops the rename');
    expect(html).toContain('Staging already has NEW.');
    expect(html).toContain('Nothing is renamed while any of these has a problem');
    expect(button(html, 'Rename in 2 environments')).toContain('disabled=""');
  });

  it('names the environments it could not read as left out, before anything happens', () => {
    const html = markup(
      createElement(AcrossDialog, {
        mode: 'delete',
        name: 'API_KEY',
        holders: [development],
        uncertain: [],
        unread: [production],
        problems: null,
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toContain('Not included, could not be read');
    expect(html).toContain(
      'Production could not be read here, so nothing is deleted from it. Open it on its own, or try again once it has been read.',
    );
    // Production is not reached, so its name is not asked for.
    expect(html).not.toContain('to confirm');
    expect(button(html, 'Delete from 1 environment')).not.toContain('disabled=""');
  });

  it('refuses a rename while an environment it could not read holds the key', () => {
    const html = markup(
      createElement(AcrossDialog, {
        mode: 'rename',
        name: 'OLD',
        initialTo: 'NEW',
        holders: [development],
        uncertain: [],
        unread: [production, staging],
        problems: () => ({ name: null, bySlug: { production: 'Could not be read just now.' } }),
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toContain('Nothing is renamed while an environment holding it is unread');
    expect(html).toContain(
      'Production could not be read just now, and holds OLD. Renaming the rest would leave the key under its old name there.',
    );
    // Staging is unread too, but holds nothing known: left out, and said.
    expect(html).toContain('Staging could not be read here, so nothing is renamed in it.');
    expect(button(html, 'Rename in 1 environment')).toContain('disabled=""');
  });
});

describe('a rename typed into the key’s own field', () => {
  // Enter in the stacked view's key field opens the same confirmation, on the
  // name typed there, so it is checked and listed exactly as from the menu.
  function renameFrom(
    to: string,
    problems: (to: string) => {
      name: string | null;
      bySlug: Readonly<Record<string, string>>;
    },
  ) {
    const checked: string[] = [];
    const html = markup(
      createElement(AcrossDialog, {
        mode: 'rename',
        name: 'OLD',
        initialTo: to,
        holders: [development, production],
        uncertain: [staging],
        problems: (next: string) => {
          checked.push(next);
          return problems(next);
        },
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    return { html, checked };
  }

  it('opens on the name typed, checked against every holder, ready to go', () => {
    const { html, checked } = renameFrom('NEW_NAME', () => ({ name: null, bySlug: {} }));
    expect(html).toMatch(/<input[^>]*value="NEW_NAME"/);
    expect(checked).toContain('NEW_NAME');
    expect(html).toContain('>Development<');
    expect(html).toContain('>Production<');
    expect(button(html, 'Rename in 2 environments')).not.toContain('disabled=""');
  });

  it('says it cannot vouch for an environment read only as far as its first page', () => {
    const { html } = renameFrom('NEW_NAME', () => ({ name: null, bySlug: {} }));
    expect(html).toContain('May also hold it, not included');
    expect(html).toContain('Staging has more keys than were read here');
  });

  it('refuses the whole rename, with each reason, when any holder would refuse it', () => {
    const { html } = renameFrom('NEW_NAME', () => ({
      name: null,
      bySlug: {
        development: 'Development already has NEW_NAME.',
        production: 'Production names keys in UPPER_SNAKE_CASE with a PROD_ prefix.',
      },
    }));
    expect(html).toContain('Development already has NEW_NAME.');
    expect(html).toContain('Production names keys in UPPER_SNAKE_CASE with a PROD_ prefix.');
    expect(html).toContain('Nothing is renamed while any of these has a problem');
    expect(button(html, 'Rename in 2 environments')).toContain('disabled=""');
  });

  it('says what is wrong with the name itself, and renames nothing', () => {
    const { html } = renameFrom('bad name', () => ({
      name: 'Use letters, digits and underscores.',
      bySlug: {},
    }));
    expect(html).toContain('Use letters, digits and underscores.');
    expect(button(html, 'Rename in 2 environments')).toContain('disabled=""');
  });

  it('opens on the key’s own name from the menu, where nothing was typed', () => {
    const html = markup(
      createElement(AcrossDialog, {
        mode: 'rename',
        name: 'OLD',
        holders: [development],
        uncertain: [],
        problems: () => ({ name: null, bySlug: {} }),
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toMatch(/<input[^>]*value="OLD"/);
  });
});

describe('the selected keys deleted from the environments chosen', () => {
  it('lists each environment with the keys it holds, and asks for production’s slug typed', () => {
    const html = markup(
      createElement(BulkDeleteAcrossDialog, {
        targets: [
          { ...development, names: ['A', 'B'] },
          { ...production, names: ['A'] },
        ],
        uncertain: [staging],
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toContain('Delete 3 secrets from 2 environments?');
    expect(html).toContain('>A, B<');
    expect(html).toContain('Staging has more keys than were read here');
    expect(html).toContain(
      'Type <span class="text-fg font-mono font-semibold">production</span> to confirm',
    );
    expect(button(html, 'Delete them')).toContain('disabled=""');
  });

  it('names a chosen environment it could not read as not deleted from', () => {
    const html = markup(
      createElement(BulkDeleteAcrossDialog, {
        targets: [{ ...development, names: ['A'] }],
        uncertain: [],
        unread: [production, staging],
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).toContain('Not included, could not be read');
    expect(html).toContain(
      'Production and Staging could not be read here, so nothing is deleted from them.',
    );
    // Production is not reached, so its slug is not asked for.
    expect(html).not.toContain('to confirm');
  });

  it('asks for nothing typed where production is not among them', () => {
    const html = markup(
      createElement(BulkDeleteAcrossDialog, {
        targets: [{ ...development, names: ['A'] }],
        uncertain: [],
        onOpenChange: () => {},
        run: async () => [],
      }),
    );
    expect(html).not.toContain('to confirm');
    expect(button(html, 'Delete them')).not.toContain('disabled=""');
  });
});
