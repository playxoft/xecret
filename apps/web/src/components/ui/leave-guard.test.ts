import { afterEach, describe, expect, it } from 'vitest';

import { beginLeavingPage, beginSignInRedirect, stayOnPage } from '@/lib/page-exit';
import {
  armLeaveGuard,
  askBeforeLeaving,
  asksBeforeUnload,
  backOnDecoy,
  DECOY_STATE_KEY,
  decoyPop,
  decoyState,
  entriesBehind,
  interceptedHref,
  isDecoyState,
  isLeaveGuardArmed,
  isLeaveGuardDecoyExposed,
  isOwnPop,
  isPlainLeftClick,
  markLeaveGuardDecoyExposed,
  stepsToLeave,
  subscribeLeaveGuard,
} from './leave-guard';
import type { AnchorFacts, ClickFlags } from './leave-guard';

/**
 * The two rules `UnsavedChangesGuard` stands on.
 *
 * They are worth pinning precisely because both failure directions are silent.
 * A false negative loses whatever was staged — in this product, plaintext
 * credentials somebody may have pasted from somewhere they cannot get again. A
 * false positive breaks ordinary navigation with a dialog about work that does
 * not exist.
 */

const PLAIN: ClickFlags = {
  defaultPrevented: false,
  button: 0,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
};

const HERE = 'https://xecret.app/acme/api-gateway/production';

function anchor(patch: Partial<AnchorFacts> = {}): AnchorFacts {
  return { href: 'https://xecret.app/acme/projects', hasDownload: false, target: '', ...patch };
}

describe('isPlainLeftClick', () => {
  it('claims an unmodified left click', () => {
    expect(isPlainLeftClick(PLAIN)).toBe(true);
  });

  it('leaves a click someone nearer has already decided', () => {
    expect(isPlainLeftClick({ ...PLAIN, defaultPrevented: true })).toBe(false);
  });

  it('leaves middle and right clicks alone', () => {
    expect(isPlainLeftClick({ ...PLAIN, button: 1 })).toBe(false);
    expect(isPlainLeftClick({ ...PLAIN, button: 2 })).toBe(false);
  });

  it.each(['metaKey', 'ctrlKey', 'shiftKey', 'altKey'] as const)(
    'leaves %s-click alone, which opens elsewhere and leaves this page standing',
    (modifier) => {
      expect(isPlainLeftClick({ ...PLAIN, [modifier]: true })).toBe(false);
    },
  );
});

describe('interceptedHref', () => {
  it('takes a link to another page in this app', () => {
    expect(interceptedHref(anchor(), HERE)).toBe('/acme/projects');
  });

  it('keeps the query and the hash of the destination', () => {
    expect(
      interceptedHref(anchor({ href: 'https://xecret.app/acme/audit?actor=me#row-3' }), HERE),
    ).toBe('/acme/audit?actor=me#row-3');
  });

  it('resolves a relative href against the current page', () => {
    expect(interceptedHref(anchor({ href: '/acme/settings' }), HERE)).toBe('/acme/settings');
  });

  it('lets a download through: a file is not a navigation', () => {
    expect(interceptedHref(anchor({ hasDownload: true }), HERE)).toBeNull();
  });

  it('lets a link that opens in another frame through', () => {
    expect(interceptedHref(anchor({ target: '_blank' }), HERE)).toBeNull();
  });

  it('still claims an explicit _self, which navigates this frame', () => {
    expect(interceptedHref(anchor({ target: '_self' }), HERE)).toBe('/acme/projects');
  });

  it('lets another origin through — that is `beforeunload`\u2019s business', () => {
    // Intercepting it would replace the browser's own guarantee with a dialog
    // the user could not act on.
    expect(interceptedHref(anchor({ href: 'https://example.com/docs' }), HERE)).toBeNull();
  });

  it('lets an API route through: signing in again leaves the app', () => {
    expect(
      interceptedHref(anchor({ href: '/api/auth/login?reauth=1&next=%2Fapp%2Fnotes' }), HERE),
    ).toBeNull();
  });

  it('lets a hash jump within this screen through', () => {
    expect(interceptedHref(anchor({ href: `${HERE}#secrets` }), HERE)).toBeNull();
  });

  it('lets a link to the page it is already on through', () => {
    expect(interceptedHref(anchor({ href: HERE }), HERE)).toBeNull();
  });

  it('claims a link that changes only the query', () => {
    // A different query is a different view of the environment, and the staged
    // work does not survive it.
    expect(interceptedHref(anchor({ href: `${HERE}?compare=staging` }), HERE)).toBe(
      '/acme/api-gateway/production?compare=staging',
    );
  });

  it('lets an unparseable href through rather than guessing', () => {
    expect(interceptedHref(anchor({ href: 'http://[' }), HERE)).toBeNull();
  });
});

describe('asksBeforeUnload', () => {
  afterEach(() => stayOnPage());

  it('asks the browser to confirm leaving staged work', () => {
    expect(asksBeforeUnload(false)).toBe(true);
  });

  it('does not ask twice when the guard is the one navigating', () => {
    expect(asksBeforeUnload(true)).toBe(false);
  });

  it('does not ask once a sign-out has been confirmed, which made the work unsaveable', () => {
    // Asking there offered a "Stay" that stranded the page: session revoked,
    // keys released, and every redirect and every lock switched off.
    beginLeavingPage();
    expect(asksBeforeUnload(false)).toBe(false);
  });

  it('still asks while a sign-out waits on its revoke, which may yet fail', () => {
    // Offline or a 5xx: the session may be live and the work savable, and the
    // sign-out navigates anyway.
    beginSignInRedirect();
    expect(asksBeforeUnload(false)).toBe(true);
  });

  it('still asks on a redirect to sign in, which nobody chose', () => {
    // The last chance to copy out a staged value that cannot be fetched again.
    beginSignInRedirect();
    expect(asksBeforeUnload(false)).toBe(true);
  });
});

describe('the armed slot', () => {
  it('is unarmed until a guard claims it, and again once it lets go', () => {
    expect(isLeaveGuardArmed()).toBe(false);

    const disarm = armLeaveGuard(() => {});
    expect(isLeaveGuardArmed()).toBe(true);

    disarm();
    expect(isLeaveGuardArmed()).toBe(false);
  });

  it('stays armed when a guard that has already been replaced disarms', () => {
    // The unmount ordering React gives on a route change: the outgoing guard's
    // cleanup runs after the incoming one has armed. Reporting "unarmed" there
    // would let the lock chord fire over a table that has just staged work.
    const disarmFirst = armLeaveGuard(() => {});
    armLeaveGuard(() => {});

    disarmFirst();

    expect(isLeaveGuardArmed()).toBe(true);
  });

  it('tells the lock chord to stand down without answering for it', () => {
    // ── The finding ──
    // `⇧L` called `onLock` directly, which zeroizes the vault and unmounts the
    // secret table — the same loss a navigation causes, through a door the
    // guard cannot watch. It cannot be handed to `askBeforeLeaving` either:
    // that path ends in `router.push`, so confirming would navigate instead of
    // locking. So the chord asks whether anything is at stake and declines.
    const asked: string[] = [];
    const disarm = armLeaveGuard((href) => asked.push(href));

    expect(isLeaveGuardArmed()).toBe(true);
    // Asking does not consume or move the guard: the Lock item in the account
    // menu is still there, and the next real navigation still gets its dialog.
    expect(askBeforeLeaving('/acme/projects')).toBe(true);
    expect(asked).toEqual(['/acme/projects']);

    disarm();
    expect(askBeforeLeaving('/acme/projects')).toBe(false);
  });

  it('tells a subscriber when it arms and disarms, and not for a stale disarm', () => {
    // The dashboard shell holds the lock screen back while work is staged and
    // shows it the moment the work is saved or discarded — which it can only
    // know by being told.
    const heard: boolean[] = [];
    const stop = subscribeLeaveGuard(() => heard.push(isLeaveGuardArmed()));

    const disarmFirst = armLeaveGuard(() => {});
    const disarmSecond = armLeaveGuard(() => {});
    disarmFirst();
    disarmSecond();
    stop();
    armLeaveGuard(() => {})();

    expect(heard).toEqual([true, true, false]);
  });
});

/**
 * Whether the guard stands on a decoy it cannot recognise again (no Navigation
 * API), published because it outlives the armed slot: the decoy stays after
 * the work is saved, and anything that adds an entry over it has to know.
 */
describe('the exposed decoy slot', () => {
  it('says whether a guard stands on a decoy it cannot recognise, saved work or not', () => {
    const owner = {};
    expect(isLeaveGuardDecoyExposed()).toBe(false);

    markLeaveGuardDecoyExposed(owner, true);
    expect(isLeaveGuardDecoyExposed()).toBe(true);
    // Disarming is the armed slot's business; the decoy is still there.
    armLeaveGuard(() => {})();
    expect(isLeaveGuardDecoyExposed()).toBe(true);

    markLeaveGuardDecoyExposed(owner, false);
    expect(isLeaveGuardDecoyExposed()).toBe(false);
  });

  it('is not cleared by a guard that no longer holds it', () => {
    const outgoing = {};
    const incoming = {};
    markLeaveGuardDecoyExposed(outgoing, true);
    markLeaveGuardDecoyExposed(incoming, true);

    markLeaveGuardDecoyExposed(outgoing, false);
    expect(isLeaveGuardDecoyExposed()).toBe(true);

    markLeaveGuardDecoyExposed(incoming, false);
    expect(isLeaveGuardDecoyExposed()).toBe(false);
  });
});

describe('the decoy’s mark in history state', () => {
  it('is added to the entry’s own state, Next’s included, and read back', () => {
    const state = decoyState({ __NA: true, tree: 't' });
    expect(state).toEqual({ __NA: true, tree: 't', [DECOY_STATE_KEY]: true });
    expect(isDecoyState(state)).toBe(true);
    expect(isDecoyState(decoyState(null))).toBe(true);
  });

  it('is read only where it was written', () => {
    for (const state of [null, undefined, {}, { __NA: true }, { [DECOY_STATE_KEY]: 'yes' }]) {
      expect(isDecoyState(state), JSON.stringify(state)).toBe(false);
    }
  });
});

describe('entriesBehind', () => {
  it('takes the Navigation API’s index, which counts only what is behind', () => {
    // Opened on the page, a dialog opened and closed with Back: two entries,
    // and the second one forward of where the tab is.
    expect(
      entriesBehind({ navigation: { currentEntry: { index: 0 } }, history: { length: 2 } }),
    ).toBe(0);
    expect(
      entriesBehind({ navigation: { currentEntry: { index: 3 } }, history: { length: 5 } }),
    ).toBe(3);
  });

  it('falls back to everything but the current entry without it, the most there can be', () => {
    expect(entriesBehind({ history: { length: 1 } })).toBe(0);
    expect(entriesBehind({ history: { length: 4 } })).toBe(3);
    expect(entriesBehind({ navigation: undefined, history: { length: 2 } })).toBe(1);
    // An entry the API cannot place (index -1) is no answer either.
    expect(
      entriesBehind({ navigation: { currentEntry: { index: -1 } }, history: { length: 2 } }),
    ).toBe(1);
    expect(entriesBehind({ navigation: { currentEntry: null }, history: { length: 2 } })).toBe(1);
  });
});

describe('stepsToLeave', () => {
  /** A tab at `index` among `paths`, as the Navigation API lists them. */
  const tab = (paths: readonly string[], index: number) => ({
    navigation: {
      currentEntry: { index },
      entries: () => paths.map((path) => ({ url: `https://xecret.test${path}` })),
    },
    history: { length: paths.length },
    location: { pathname: paths[index]! },
  });

  it('goes back to the nearest entry that is another page, past every duplicate of this one', () => {
    // The page, the decoy: two back would do. A duplicate a reload left
    // behind under them: three.
    expect(stepsToLeave(tab(['/app/acme', '/env', '/env'], 2))).toBe(2);
    expect(stepsToLeave(tab(['/app/acme', '/env', '/env', '/env'], 3))).toBe(3);
  });

  it('counts the settings dialog’s entries as this page, which they are', () => {
    const paths = ['/app/acme', '/env', '/env', '/env'];
    const browser = tab(paths, 3);
    browser.navigation.entries = () => [
      { url: 'https://xecret.test/app/acme' },
      { url: 'https://xecret.test/env' },
      { url: 'https://xecret.test/env?settings=policy' },
      { url: 'https://xecret.test/env' },
    ];
    expect(stepsToLeave(browser)).toBe(3);
  });

  it('goes back past them all when none is another page: what came before is another site', () => {
    expect(stepsToLeave(tab(['/env', '/env'], 1))).toBe(2);
  });

  it('goes back two, never more than there can be, without the Navigation API', () => {
    expect(stepsToLeave({ history: { length: 5 } })).toBe(2);
    expect(stepsToLeave({ history: { length: 2 } })).toBe(1);
  });
});

describe('isOwnPop', () => {
  it('is only the pop that lands where the guard was going, however late it arrives', () => {
    expect(isOwnPop({ target: 3 }, 3)).toBe(true);
    expect(isOwnPop({ target: 3 }, 4)).toBe(false);
  });

  it('is the first pop where the browser cannot say where it lands', () => {
    expect(isOwnPop({ target: null }, null)).toBe(true);
    expect(isOwnPop({ target: null }, 5)).toBe(true);
  });

  it('is none while the guard is going nowhere', () => {
    expect(isOwnPop(null, 3)).toBe(false);
  });
});

describe('backOnDecoy', () => {
  it('is a landing on the decoy or above it, from an entry something else added over it', () => {
    expect(backOnDecoy(2, 2)).toBe(true);
    expect(backOnDecoy(2, 3)).toBe(true);
    expect(backOnDecoy(2, 1)).toBe(false);
  });

  it('cannot be told without both indexes', () => {
    expect(backOnDecoy(null, 2)).toBe(false);
    expect(backOnDecoy(2, null)).toBe(false);
  });
});

describe('decoyPop', () => {
  const pop = { own: false, decoy: true, backOnDecoy: false, armed: false };

  it('ignores a pop the guard asked for itself, before anything else', () => {
    expect(decoyPop({ ...pop, own: true, armed: true })).toBe('ours');
    expect(decoyPop({ ...pop, own: true, decoy: false })).toBe('ours');
  });

  it('leaves a pop alone when there is no decoy to spend', () => {
    expect(decoyPop({ ...pop, decoy: false, armed: true })).toBe('not-ours');
  });

  it('leaves a return to the decoy alone: Back from the settings dialog over it closes the dialog', () => {
    expect(decoyPop({ ...pop, backOnDecoy: true })).toBe('not-ours');
    expect(decoyPop({ ...pop, backOnDecoy: true, armed: true })).toBe('not-ours');
  });

  it('asks when the decoy is spent with work at stake, and follows through when not', () => {
    expect(decoyPop({ ...pop, armed: true })).toBe('ask');
    expect(decoyPop(pop)).toBe('follow-through');
  });
});
