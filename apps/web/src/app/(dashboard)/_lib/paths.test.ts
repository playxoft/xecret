import { describe, expect, it } from 'vitest';

import {
  adminTabFromQuery,
  apiPath,
  appPath,
  canonicalOrgAddress,
  canonicalProjectAddress,
  ENVIRONMENT_SETTINGS_SECTIONS,
  environmentSettingsSectionFromPath,
  environmentSettingsSectionFromQuery,
  ENVIRONMENT_SETTINGS_ENV_PARAM,
  parseDashboardPath,
  settingsEnvironmentFromQuery,
  withEnvironmentSettings,
  withQuery,
} from './paths';

/**
 * The query builder every paginated screen composes its requests with.
 *
 * The case these exist for: a path that already carries a query string. The
 * audit log builds its filters once and then asks for the next page of *those*
 * filters, which used to append a second `?` and send
 * `…?action=secret.read?cursor=…` — read by the server as an `action` of
 * `secret.read?cursor=…`, so every filtered log 400'd the moment somebody
 * scrolled past the first page.
 */
describe('withQuery', () => {
  it('appends to a path with no query string', () => {
    expect(withQuery('/api/orgs/acme/audit', { limit: 50 })).toBe('/api/orgs/acme/audit?limit=50');
  });

  it('returns the path untouched when every value is absent', () => {
    expect(withQuery('/api/orgs/acme/audit', { action: undefined })).toBe('/api/orgs/acme/audit');
  });

  it('merges into a path that already has one', () => {
    const filtered = withQuery(apiPath.audit('acme'), { action: 'secret.read' });
    const paged = withQuery(filtered, { cursor: 'abc' });

    expect(paged).toBe('/api/orgs/acme/audit?action=secret.read&cursor=abc');
    // The shape of the bug, stated directly: one `?`, not two.
    expect(paged.split('?')).toHaveLength(2);
  });

  it('keeps every existing parameter, not just the first', () => {
    const paged = withQuery('/api/orgs/acme/audit?action=secret.read&outcome=denied', {
      cursor: 'abc',
    });

    const params = new URLSearchParams(paged.slice(paged.indexOf('?') + 1));
    expect(params.get('action')).toBe('secret.read');
    expect(params.get('outcome')).toBe('denied');
    expect(params.get('cursor')).toBe('abc');
  });

  it('lets a new value replace one already in the path', () => {
    // Paging is "the same query, one page on", and the cursor is the part that
    // moves. Two `cursor=` parameters would be a query the server reads the
    // wrong half of.
    expect(withQuery('/api/orgs/acme/audit?cursor=one', { cursor: 'two' })).toBe(
      '/api/orgs/acme/audit?cursor=two',
    );
  });

  it('drops a query string that held nothing', () => {
    expect(withQuery('/api/orgs/acme/audit?', {})).toBe('/api/orgs/acme/audit');
  });

  it('encodes what it merges', () => {
    expect(withQuery('/api/orgs/acme/audit?action=secret.read', { cursor: 'a b&c' })).toBe(
      '/api/orgs/acme/audit?action=secret.read&cursor=a+b%26c',
    );
  });
});

/**
 * The plans page lives under the organisation's `settings`, which is already
 * reserved — so it shadows no project, whatever projects already exist.
 */
describe('the plans page', () => {
  it('sits under settings, beside billing', () => {
    expect(appPath.orgPlans('acme')).toBe('/app/acme/settings/plans');
  });

  it('is read as an organisation page, not a project', () => {
    expect(parseDashboardPath(appPath.orgPlans('acme'))).toEqual({
      orgId: 'acme',
      projectId: null,
      envSlug: null,
      isAccountArea: false,
      isAdminArea: false,
    });
  });
});

const PROJECT_ID = '0193f2a1-7c3e-7d2a-9b1f-2a3b4c5d6e7f';

/**
 * A project's pages are named by its id, so an address never says what a
 * project is called. The environment stays named by slug; the organisation is
 * named by its id too (see "an organisation address" below).
 */
describe('a project address', () => {
  it('names the project by id, and the environment by slug', () => {
    expect(appPath.project('acme', PROJECT_ID)).toBe(`/app/acme/${PROJECT_ID}`);
    expect(appPath.environment('acme', PROJECT_ID, 'production')).toBe(
      `/app/acme/${PROJECT_ID}/production`,
    );
    // The settings open over the environment's own page, the section in the query.
    expect(appPath.environmentSettings('acme', PROJECT_ID, 'production')).toBe(
      `/app/acme/${PROJECT_ID}/production?settings=general`,
    );
    expect(appPath.environmentSettings('acme', PROJECT_ID, 'production', 'policy')).toBe(
      `/app/acme/${PROJECT_ID}/production?settings=policy`,
    );
  });

  it('is read back into the same three parts', () => {
    expect(parseDashboardPath(`/app/acme/${PROJECT_ID}`)).toEqual({
      orgId: 'acme',
      projectId: PROJECT_ID,
      envSlug: null,
      isAccountArea: false,
      isAdminArea: false,
    });
    expect(parseDashboardPath(`/app/acme/${PROJECT_ID}/production/settings`)).toEqual({
      orgId: 'acme',
      projectId: PROJECT_ID,
      envSlug: 'production',
      isAccountArea: false,
      isAdminArea: false,
    });
  });

  it('still reads an organisation page in the project slot as the organisation’s', () => {
    for (const page of ['settings', 'members', 'tokens', 'audit']) {
      expect(parseDashboardPath(`/app/acme/${page}`).projectId, page).toBeNull();
    }
  });

  it('talks to the API with the same segment its URL holds', () => {
    // The API takes the id or the slug, so the screens hand it whichever their
    // own address carries — and the two halves of this module still agree.
    expect(apiPath.environment('acme', PROJECT_ID, 'production')).toBe(
      `/api/orgs/acme/projects/${PROJECT_ID}/environments/production`,
    );
  });
});

/**
 * An address from before project pages were named by id: a bookmark, a chat
 * link, an old read-alert digest. It must arrive, at the same page.
 */
describe('the address an old project link is replaced with', () => {
  const at = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });

  it('swaps the slug for the id and keeps the environment and the page beneath it', () => {
    expect(canonicalProjectAddress(at('/app/acme/payments-api'), PROJECT_ID)).toBe(
      `/app/acme/${PROJECT_ID}`,
    );
    expect(canonicalProjectAddress(at('/app/acme/payments-api/production'), PROJECT_ID)).toBe(
      `/app/acme/${PROJECT_ID}/production`,
    );
    expect(
      canonicalProjectAddress(at('/app/acme/payments-api/production/settings'), PROJECT_ID),
    ).toBe(`/app/acme/${PROJECT_ID}/production/settings`);
  });

  it('keeps the query string and the fragment exactly as they were', () => {
    expect(
      canonicalProjectAddress(
        at('/app/acme/payments-api/production/settings', '?tab=keys&x=1', '#rotate-key'),
        PROJECT_ID,
      ),
    ).toBe(`/app/acme/${PROJECT_ID}/production/settings?tab=keys&x=1#rotate-key`);
  });

  it('keeps a sub-path it has never heard of, and a trailing slash', () => {
    expect(
      canonicalProjectAddress(at('/app/acme/payments-api/production/some/later/tab/'), PROJECT_ID),
    ).toBe(`/app/acme/${PROJECT_ID}/production/some/later/tab/`);
  });

  it('changes only the project segment — never the organisation, never an environment', () => {
    // An organisation and an environment can share the project's slug; only
    // the fourth segment moves.
    expect(canonicalProjectAddress(at('/app/web/web/web'), PROJECT_ID)).toBe(
      `/app/web/${PROJECT_ID}/web`,
    );
  });

  it('touches nothing that is not a project page', () => {
    for (const pathname of [
      '/app',
      '/app/acme',
      '/app/acme/members',
      '/app/acme/settings/billing',
      '/app/settings/account',
      '/app/admin',
      '/invite/abc',
      '//app/acme/payments-api',
    ]) {
      expect(canonicalProjectAddress(at(pathname), PROJECT_ID), pathname).toBeNull();
    }
  });
});

/**
 * An organisation is named by its id everywhere the dashboard builds an
 * address: its own pages, its settings, its members, tokens and audit, and
 * every project beneath it.
 */
describe('an organisation address', () => {
  const ORG = '0193f2a1-0000-7000-8000-00000000a001';

  it('names the organisation by id on every page and on the API', () => {
    expect(appPath.org(ORG)).toBe(`/app/${ORG}`);
    expect(appPath.orgSettings(ORG)).toBe(`/app/${ORG}/settings`);
    expect(appPath.orgBilling(ORG)).toBe(`/app/${ORG}/settings/billing`);
    expect(appPath.members(ORG)).toBe(`/app/${ORG}/members`);
    expect(appPath.tokens(ORG)).toBe(`/app/${ORG}/tokens`);
    expect(appPath.audit(ORG)).toBe(`/app/${ORG}/audit`);
    expect(appPath.environment(ORG, PROJECT_ID, 'production')).toBe(
      `/app/${ORG}/${PROJECT_ID}/production`,
    );
    expect(apiPath.org(ORG)).toBe(`/api/orgs/${ORG}`);
    expect(apiPath.secrets(ORG, PROJECT_ID, 'production')).toBe(
      `/api/orgs/${ORG}/projects/${PROJECT_ID}/environments/production/secrets`,
    );
  });

  it('is read back as the organisation’s id', () => {
    expect(parseDashboardPath(`/app/${ORG}/${PROJECT_ID}/production`)).toMatchObject({
      orgId: ORG,
      projectId: PROJECT_ID,
      envSlug: 'production',
    });
    expect(parseDashboardPath(`/app/${ORG}/settings/roles`)).toMatchObject({
      orgId: ORG,
      projectId: null,
    });
  });

  it('leaves the account area and the admin page where they were', () => {
    expect(appPath.account()).toBe('/app/settings/account');
    expect(appPath.admin()).toBe('/app/admin');
    expect(parseDashboardPath('/app/settings/account').orgId).toBeNull();
    expect(parseDashboardPath('/app/admin').orgId).toBeNull();
  });
});

/**
 * An address from before organisations were named by id: a bookmark, an email
 * the product sent, a link an older CLI printed. It must arrive, at the same
 * page, with the rest of the address untouched.
 */
describe('the address an old organisation link is replaced with', () => {
  const ORG = '0193f2a1-0000-7000-8000-00000000a001';
  const at = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });

  it('swaps the slug for the id and keeps every page beneath it', () => {
    expect(canonicalOrgAddress(at('/app/acme'), ORG)).toBe(`/app/${ORG}`);
    expect(canonicalOrgAddress(at('/app/acme/settings/billing'), ORG)).toBe(
      `/app/${ORG}/settings/billing`,
    );
    expect(canonicalOrgAddress(at('/app/acme/members'), ORG)).toBe(`/app/${ORG}/members`);
    expect(canonicalOrgAddress(at(`/app/acme/${PROJECT_ID}/production/settings`), ORG)).toBe(
      `/app/${ORG}/${PROJECT_ID}/production/settings`,
    );
  });

  it('keeps a project slug an even older address carries, for the project’s own redirect', () => {
    expect(canonicalOrgAddress(at('/app/acme/payments-api/production'), ORG)).toBe(
      `/app/${ORG}/payments-api/production`,
    );
  });

  it('keeps the query string and the fragment exactly as they were', () => {
    expect(
      canonicalOrgAddress(at('/app/acme/settings/billing', '?checkout=returned', '#plans'), ORG),
    ).toBe(`/app/${ORG}/settings/billing?checkout=returned#plans`);
  });

  it('touches nothing that names no organisation', () => {
    for (const pathname of ['/app', '/app/settings/account', '/app/admin', '/other/acme', '']) {
      expect(canonicalOrgAddress(at(pathname), ORG), pathname).toBeNull();
    }
  });
});

/**
 * The settings sections' addresses. Under `settings` at both places it
 * appears, so none of them can be shadowed: `settings` is reserved for
 * organisations and projects alike.
 */
describe('the settings sections', () => {
  it('put the organisation’s sections under its settings, General at the area itself', () => {
    expect(appPath.orgSettings('acme')).toBe('/app/acme/settings');
    expect(
      [
        appPath.orgRoles('acme'),
        appPath.orgSingleSignOn('acme'),
        appPath.orgPolicies('acme'),
        appPath.orgWebhooks('acme'),
        appPath.orgBilling('acme'),
        appPath.orgPlans('acme'),
        appPath.orgDanger('acme'),
      ].map((path) => path.replace('/app/acme/settings/', '')),
    ).toEqual(['roles', 'single-sign-on', 'policies', 'webhooks', 'billing', 'plans', 'danger']);
  });

  it('read every one of them as an organisation page, not a project', () => {
    for (const path of [appPath.orgWebhooks('acme'), appPath.orgDanger('acme')]) {
      expect(parseDashboardPath(path), path).toEqual({
        orgId: 'acme',
        projectId: null,
        envSlug: null,
        isAccountArea: false,
        isAdminArea: false,
      });
    }
  });

  it('keep the account’s sections in the account area', () => {
    for (const path of [
      appPath.account(),
      appPath.settingsAppearance(),
      appPath.settingsSignIn(),
      appPath.settingsVault(),
      appPath.settingsUnlock(),
      appPath.settingsDevices(),
      appPath.settingsDanger(),
    ]) {
      expect(path.startsWith('/app/settings/'), path).toBe(true);
      expect(parseDashboardPath(path).isAccountArea, path).toBe(true);
    }
  });

  it('read an environment’s sections as that environment, at the old address and the new', () => {
    const production = {
      orgId: 'acme',
      projectId: 'payments-api',
      envSlug: 'production',
      isAccountArea: false,
      isAdminArea: false,
    };
    // The address the sections had as pages, which still answers with a
    // redirect: the shell is already on the right environment while it does.
    expect(parseDashboardPath('/app/acme/payments-api/production/settings/policy')).toEqual(
      production,
    );
    // The dialog's: the environment's own path, which is all the shell reads.
    const open = new URL(
      appPath.environmentSettings('acme', 'payments-api', 'production', 'policy'),
      'https://xecret.test',
    );
    expect(parseDashboardPath(open.pathname)).toEqual(production);
  });
});

/**
 * The admin page sits where an organisation slug would. `admin` is reserved,
 * so no organisation shadows it — and the shell must not read it as one, or
 * every sidebar link would point into `/app/admin/…`.
 */
describe('the admin page', () => {
  it('is at /app/admin', () => {
    expect(appPath.admin()).toBe('/app/admin');
  });

  it('is read as no organisation at all', () => {
    expect(parseDashboardPath(appPath.admin())).toEqual({
      orgId: null,
      projectId: null,
      envSlug: null,
      isAccountArea: false,
      isAdminArea: true,
    });
  });

  it('keeps one organisation’s and one account’s pages inside the admin area', () => {
    const ORG_ID = '0190f5b2-6c1e-7a00-8000-0000000000aa';
    const USER_ID = '0190f5b2-6c1e-7a00-8000-0000000000bb';
    expect(appPath.adminOrganization(ORG_ID)).toBe(`/app/admin/organizations/${ORG_ID}`);
    expect(appPath.adminUser(USER_ID)).toBe(`/app/admin/users/${USER_ID}`);
    expect(appPath.adminOrganization('org 1/../x')).toBe(
      '/app/admin/organizations/org%201%2F..%2Fx',
    );

    // Never "an organisation called admin, its project called organizations":
    // the shell must not point its sidebar into somebody's organisation.
    for (const pathname of [
      appPath.adminOrganization(ORG_ID),
      appPath.adminUser(USER_ID),
      `${appPath.adminUser(USER_ID)}/`,
      '/app/admin/organizations',
      '/app/admin/some/later/page',
    ]) {
      expect(parseDashboardPath(pathname), pathname).toEqual({
        orgId: null,
        projectId: null,
        envSlug: null,
        isAccountArea: false,
        isAdminArea: true,
      });
      expect(
        canonicalProjectAddress({ pathname, search: '', hash: '' }, ORG_ID),
        pathname,
      ).toBeNull();
    }
  });

  it('names its tabs in the address, Overview by none', () => {
    expect(appPath.adminTab('overview')).toBe('/app/admin');
    expect(appPath.adminTab('users')).toBe('/app/admin?tab=users');
    expect(appPath.adminTab('promo-codes')).toBe('/app/admin?tab=promo-codes');
    expect(adminTabFromQuery('organizations')).toBe('organizations');
    expect(adminTabFromQuery('admins')).toBe('admins');
    for (const value of [null, undefined, '', 'billing', 'Users', '__proto__']) {
      expect(adminTabFromQuery(value), String(value)).toBe('overview');
    }
  });

  it('keys its monitoring API by id, and encodes it', () => {
    expect(apiPath.adminOverview()).toBe('/api/admin/overview');
    expect(apiPath.adminOrganizations()).toBe('/api/admin/organizations');
    expect(apiPath.adminOrganization('org 1')).toBe('/api/admin/organizations/org%201');
    expect(apiPath.adminUsers()).toBe('/api/admin/users');
    expect(apiPath.adminUser('user/1')).toBe('/api/admin/users/user%2F1');
    expect(withQuery(apiPath.adminUsers(), { q: 'ada@example.com', cursor: 'abc' })).toBe(
      '/api/admin/users?q=ada%40example.com&cursor=abc',
    );
  });

  it('keys its API by organisation id, and encodes it', () => {
    expect(apiPath.adminGrant('org 1')).toBe('/api/admin/organizations/org%201/grant');
    expect(apiPath.adminGrantEnd('org-1')).toBe('/api/admin/organizations/org-1/grant/end');
    expect(apiPath.adminPromoCodeRevoke('code-1')).toBe('/api/admin/promo-codes/code-1/revoke');
    expect(apiPath.adminAdmins()).toBe('/api/admin/admins');
    expect(apiPath.adminRemoveAdmin('user 1')).toBe('/api/admin/admins/user%201/remove');
  });

  it('leaves an owner’s promo code beside the rest of billing', () => {
    expect(apiPath.billingPromoCode('acme')).toBe('/api/orgs/acme/billing/promo-code');
    expect(apiPath.billingPromoCodeRedeem('acme')).toBe('/api/orgs/acme/billing/promo-code/redeem');
  });
});

/**
 * An environment's settings open in a dialog over its page, and the address
 * names the open section: `?settings=policy`. The addresses the sections had
 * as pages redirect there.
 */
describe('an environment’s settings address', () => {
  const at = (search: string, hash = '') => ({
    pathname: '/app/acme/payments-api/production',
    search,
    hash,
  });

  it('reads the open section from the query, and nothing as closed', () => {
    expect(environmentSettingsSectionFromQuery(null)).toBeNull();
    expect(environmentSettingsSectionFromQuery(undefined)).toBeNull();
    for (const section of ENVIRONMENT_SETTINGS_SECTIONS) {
      expect(environmentSettingsSectionFromQuery(section)).toBe(section);
    }
  });

  it('opens General for a value that names no section, rather than nothing', () => {
    for (const value of ['', 'Policy', 'billing', '__proto__', 'policy/']) {
      expect(environmentSettingsSectionFromQuery(value), value).toBe('general');
    }
  });

  it('opens and closes on the address it is at, keeping everything else in it', () => {
    expect(withEnvironmentSettings(at(''), 'general')).toBe(
      '/app/acme/payments-api/production?settings=general',
    );
    expect(withEnvironmentSettings(at('?settings=general'), 'danger')).toBe(
      '/app/acme/payments-api/production?settings=danger',
    );
    expect(withEnvironmentSettings(at('?settings=policy'), null)).toBe(
      '/app/acme/payments-api/production',
    );
    // Another parameter and a fragment are not the dialog's to drop.
    expect(withEnvironmentSettings(at('?view=all&settings=policy', '#DB_URL'), null)).toBe(
      '/app/acme/payments-api/production?view=all#DB_URL',
    );
    expect(withEnvironmentSettings(at('?view=all', '#DB_URL'), 'inheritance')).toBe(
      '/app/acme/payments-api/production?view=all&settings=inheritance#DB_URL',
    );
  });

  it('reads the old pages’ addresses as the section each one was', () => {
    expect(environmentSettingsSectionFromPath(undefined)).toBe('general');
    expect(environmentSettingsSectionFromPath([])).toBe('general');
    expect(environmentSettingsSectionFromPath(['encryption'])).toBe('encryption');
    expect(environmentSettingsSectionFromPath(['inheritance'])).toBe('inheritance');
    expect(environmentSettingsSectionFromPath(['policy'])).toBe('policy');
    expect(environmentSettingsSectionFromPath(['danger'])).toBe('danger');
  });

  it('reads a path below settings that was never a section as nothing, which is a 404', () => {
    for (const segments of [['nonsense'], ['policy', 'extra'], ['Policy'], ['']]) {
      expect(environmentSettingsSectionFromPath(segments), segments.join('/')).toBeNull();
    }
  });
});

describe('whose settings the address names', () => {
  const at = (search: string) => ({ pathname: '/app/acme/api/production', search, hash: '' });
  const offered = [{ slug: 'development' }, { slug: 'staging' }, { slug: 'production' }];

  it('is an environment on offer, else the one the dialog opens on', () => {
    expect(settingsEnvironmentFromQuery('staging', offered, 'production')).toBe('staging');
    expect(settingsEnvironmentFromQuery(null, offered, 'production')).toBe('production');
    expect(settingsEnvironmentFromQuery('', offered, 'production')).toBe('production');
    // One since deleted, or never there, opens on one that exists.
    expect(settingsEnvironmentFromQuery('deleted', offered, 'production')).toBe('production');
    expect(ENVIRONMENT_SETTINGS_ENV_PARAM).toBe('settingsEnv');
  });

  it('is written with the section, taken off with `null`, kept when not mentioned, and closed with it', () => {
    expect(withEnvironmentSettings(at('?envs=all'), 'general', 'staging')).toBe(
      '/app/acme/api/production?envs=all&settings=general&settingsEnv=staging',
    );
    expect(withEnvironmentSettings(at('?settings=general&settingsEnv=staging'), 'policy')).toBe(
      '/app/acme/api/production?settings=policy&settingsEnv=staging',
    );
    expect(
      withEnvironmentSettings(at('?settings=general&settingsEnv=staging'), 'general', null),
    ).toBe('/app/acme/api/production?settings=general');
    expect(
      withEnvironmentSettings(at('?envs=all&settings=general&settingsEnv=staging'), null),
    ).toBe('/app/acme/api/production?envs=all');
  });
});
