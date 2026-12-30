'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import { api, errorMessage, isApiError } from '@/lib/api';
import { formatAbsoluteTime, formatRelativeTime, pluralize, toIsoString } from '@/lib/format';
import { PageHeader } from '@/components/layout';
import {
  Alert,
  Badge,
  Button,
  ChevronDownIcon,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  FileTextIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui';
import type { Member, MemberListResponse } from '@/components/members/types';
import type { ProjectListResponse } from '@/components/projects/types';
import type { AuditEvent, AuditListResponse } from '@/components/tokens/types';
import { apiPath, withQuery } from '../_lib/paths';
import { useApiResource } from '../_lib/use-api-resource';
import { infiniteScrollSupported, useInfiniteScroll } from '../_lib/use-infinite-scroll';

/**
 * The audit log: every mutation, every decryption, every denial.
 *
 * Server-filtered, keyset-paginated — the accumulate-on-load-more shape
 * `useSecretList` uses, because an offset would shift under this table's own
 * write load. Changing any filter starts the accumulation over from the top.
 *
 * The scanned window is printed, not implied: the server clamps queries to
 * ninety days, and a page that silently showed less than it was asked for
 * would be lying about history — the one thing an audit page cannot do.
 */

const OUTCOME_TONE = { success: undefined, denied: 'warning', error: 'danger' } as const;

/** Actions offered as filters. A plain list, not an import: the filter is a
 *  convenience over the stored strings, and an old row's action must remain
 *  filterable even if a later release renames the constant that wrote it.
 *  Exported so a test can hold it to the actions the product writes. */
export const AUDIT_FILTER_ACTIONS = [
  'secret.read',
  'secret.revealed',
  'secret.created',
  'secret.updated',
  'secret.rotated',
  'secret.deleted',
  // Erased by the daily purge, thirty days after `secret.deleted` (or at the
  // end of the plan's restore window): the record a reviewer looks for when a
  // deleted secret can no longer be brought back.
  'secret.purged',
  'secret.imported',
  // P19 (review round 1, L11): references, promotion, restore, policies,
  // overrides and webhooks.
  'environment.parent_changed',
  'environment.link_crosses_protection',
  'environment.promoted',
  'environment.restored',
  'environment.policy_changed',
  // ADR 0009, Phase 5: the in-place upgrade from server-side encryption — the
  // record a reviewer looks for to see when the server stopped being able to
  // read an environment.
  'environment.encryption_upgraded',
  'org.policy_changed',
  'override.set',
  'override.removed',
  // Secret Notes: the organisation's shared pages. Never a title — the server
  // cannot read one — only which page, and who.
  'note.page_created',
  'note.page_shared',
  'note.page_unshared',
  'note.page_rekeyed',
  'note.page_trashed',
  'note.page_restored',
  'note.page_deleted',
  'note.settings_changed',
  'note.share_link_created',
  'webhook.created',
  'webhook.updated',
  'webhook.deleted',
  'webhook.secret_rotated',
  'webhook.disabled',
  'member.invited',
  'member.joined',
  'member.jit_joined',
  'member.jit_denied',
  'member.removed',
  'member.role_changed',
  'member.suspended',
  'member.reinstated',
  'member.custom_role_changed',
  'role.created',
  'role.updated',
  'role.deleted',
  'invitation.revoked',
  'access.granted',
  'access.revoked',
  'access.denied',
  'token.authorized',
  'token.created',
  'token.revoked',
  'auth.login',
  'auth.signup',
  'auth.identity_linked',
  'auth.sso_exemption_used',
  'auth.sign_in_declined',
  'auth.login_failed',
  'auth.reauthenticated',
  'auth.logout',
  'auth.autolock_changed',
  'org.sso.enabled',
  'org.sso.portal_link_created',
  'org.sso.required_toggled',
  'org.sso.jit_toggled',
  'plan.changed',
  'billing.checkout_started',
  'billing.plan_change_requested',
  'billing.portal_opened',
  'billing.seats_synced',
  'billing.payment_failed',
  'billing.refunded',
  'billing.dispute_opened',
  'billing.region_mismatch',
  'billing.duplicate_subscription',
  'billing.drift_detected',
  'billing.usage_reported',
] as const;

interface Filters {
  action: string;
  outcome: string;
  projectSlug: string;
  /**
   * User ids, in selection order. Several, because the question this page gets
   * asked is "what did these two people do", and a single-value filter turns
   * that into two passes the reader has to interleave by eye.
   *
   * Ids rather than the email addresses they are chosen by: an address is what
   * a person recognises, and `actorId` is what the row was written with. A
   * member who changes their address keeps their history either way.
   */
  actorIds: readonly string[];
}

const NO_FILTER = 'all';

/** What the member listing clamps a page to, so three requests is 600 people. */
const ACTOR_PAGE_SIZE = 200;

/**
 * How far the actor picker will page before it stops and says so.
 *
 * The listing is paginated and this used to read exactly one page of it, which
 * meant an organisation past that boundary had colleagues who simply could not
 * be filtered on — with nothing on screen to say a name was missing rather than
 * absent from the log. Three pages covers every organisation this product has,
 * and the menu admits the horizon on the one that does not, because an audit
 * screen that quietly narrows what you can ask about is the wrong kind of quiet.
 */
const ACTOR_MAX_PAGES = 3;

export function AuditScreen({ orgId }: { orgId: string }) {
  const projects = useApiResource<ProjectListResponse>(apiPath.projects(orgId));

  const members = useFilterableMembers(orgId);

  const [filters, setFilters] = useState<Filters>({
    action: NO_FILTER,
    outcome: NO_FILTER,
    projectSlug: NO_FILTER,
    actorIds: [],
  });

  // The accumulated result carries the filter key it belongs to, exactly as
  // `useApiResource` carries its path: a slow response for an old filter set
  // renders as absent rather than under the new heading, and no state is ever
  // written synchronously inside the effect.
  interface Accumulated {
    key: string;
    events: readonly AuditEvent[];
    nextCursor: string | null;
    window: { from: string; to: string } | null;
    error: unknown;
  }

  // The actor ids are sorted into the key, not appended in click order: picking
  // two people in the other order is the same query, and re-fetching for it
  // would throw away a log somebody had already scrolled a long way down.
  const filterKey = [
    orgId,
    filters.action,
    filters.outcome,
    filters.projectSlug,
    [...filters.actorIds].sort().join(','),
  ].join('|');
  const [state, setState] = useState<Accumulated>({
    key: '',
    events: [],
    nextCursor: null,
    window: null,
    error: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  /**
   * Why the last "next page" failed, and which filter set it belongs to.
   *
   * Tagged with the key for the same reason the accumulated page is: changing a
   * filter starts a new query, and a failure from the old one must not block
   * the new one's sentinel or print a message about a request nobody made.
   *
   * Held apart from `state.error` on purpose. That one replaces the table with
   * an alert, which is right for a first page that would not load and wrong for
   * a second one: the rows already read are still good, still on screen, and the
   * only thing that failed is the offer of more.
   */
  const [pagingError, setPagingError] = useState<{ key: string; cause: unknown } | null>(null);

  // Every filter this query carries, in one object, built once. The paged
  // request is the same object plus a cursor — one `withQuery` call rather than
  // a second one wrapped around the first, which appended a second `?` and sent
  // `…?action=secret.read?cursor=…` for every filtered page.
  const queryParams = useMemo(
    () => ({
      action: filters.action === NO_FILTER ? undefined : filters.action,
      outcome: filters.outcome === NO_FILTER ? undefined : filters.outcome,
      projectSlug: filters.projectSlug === NO_FILTER ? undefined : filters.projectSlug,
      // Sorted for the same reason the key is, so the two agree on what one
      // query is. `undefined` when nothing is selected: an empty `actorIds=`
      // would be a filter that matches nobody if the server ever stopped
      // ignoring it.
      actorIds: filters.actorIds.length === 0 ? undefined : [...filters.actorIds].sort().join(','),
    }),
    [filters],
  );

  const firstPagePath = withQuery(apiPath.audit(orgId), queryParams);

  useEffect(() => {
    const controller = new AbortController();

    api
      .get<AuditListResponse>(firstPagePath, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        setState({
          key: filterKey,
          events: page.data,
          nextCursor: page.nextCursor,
          window: page.window,
          error: null,
        });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setState({ key: filterKey, events: [], nextCursor: null, window: null, error: cause });
      });

    return () => controller.abort();
  }, [firstPagePath, filterKey]);

  const current = state.key === filterKey ? state : null;
  const events = current?.events ?? [];
  const nextCursor = current?.nextCursor ?? null;
  const window = current?.window ?? null;
  const error = current?.error ?? null;
  const loading = current === null || loadingMore;
  const pageProblem = pagingError?.key === filterKey ? pagingError.cause : null;

  // Called from an event handler or from the scroll sentinel's observer
  // callback, never from a render, so the synchronous setState is fine — it is
  // what stops a second request for the same page.
  const loadMore = useCallback(() => {
    if (nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    setPagingError(null);

    api
      .get<AuditListResponse>(
        withQuery(apiPath.audit(orgId), { ...queryParams, cursor: nextCursor }),
      )
      .then((page) => {
        setState((previous) =>
          previous.key === filterKey
            ? {
                ...previous,
                events: [...previous.events, ...page.data],
                nextCursor: page.nextCursor,
                window: page.window,
              }
            : previous,
        );
      })
      .catch((cause: unknown) => {
        // The cursor is kept: the rows already read stay, the offer of more
        // stays, and what stops is the *automatic* asking. Without this the
        // sentinel was still on screen, still intersecting, and re-observed on
        // every `loading` transition — so one 429 became a request per frame
        // against the endpoint that had just asked for less.
        setPagingError({ key: filterKey, cause });
      })
      .finally(() => setLoadingMore(false));
  }, [filterKey, orgId, queryParams, loadingMore, nextCursor]);

  // ── More rows on scroll, rather than on a click ──
  //
  // An audit log is read by scanning: the question is usually "when did this
  // start", and the answer is somewhere down the page. A button every fifty
  // rows made that a sequence of clicks, each one moving the button away from
  // the cursor that had just found it.
  const sentinel = useInfiniteScroll<HTMLDivElement>({
    onLoadMore: loadMore,
    hasMore: nextCursor !== null,
    loading: loadingMore,
    // Asking again is the reader's decision once a page has failed; see the
    // Retry beside the sentinel below.
    blocked: pageProblem !== null,
  });
  const scrollLoads = infiniteScrollSupported();

  const forbidden = isApiError(error) && (error.code === 'forbidden' || error.code === 'not_found');

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Audit log"
        description="Every mutation, every decryption, and every denial, with who, when, from where, and the outcome."
      />

      {forbidden ? (
        <Alert tone="info" title="Owners and admins only">
          The audit log is an organisation-wide record, including activity in projects you cannot
          see. Ask an owner or admin when you need something from it.
        </Alert>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <FilterSelect
              label="Action"
              value={filters.action}
              onChange={(action) => setFilters((f) => ({ ...f, action }))}
              options={[
                { value: NO_FILTER, label: 'All actions' },
                ...AUDIT_FILTER_ACTIONS.map((action) => ({ value: action, label: action })),
              ]}
            />
            <FilterSelect
              label="Outcome"
              value={filters.outcome}
              onChange={(outcome) => setFilters((f) => ({ ...f, outcome }))}
              options={[
                { value: NO_FILTER, label: 'All outcomes' },
                { value: 'success', label: 'Success' },
                { value: 'denied', label: 'Denied' },
                { value: 'error', label: 'Error' },
              ]}
            />
            <ActorFilter
              selected={filters.actorIds}
              members={members.members}
              truncated={members.truncated}
              onChange={(actorIds) => setFilters((f) => ({ ...f, actorIds }))}
            />
            <FilterSelect
              label="Project"
              value={filters.projectSlug}
              onChange={(projectSlug) => setFilters((f) => ({ ...f, projectSlug }))}
              options={[
                { value: NO_FILTER, label: 'All projects' },
                ...(projects.data?.projects ?? []).map((project) => ({
                  value: project.slug,
                  label: project.name,
                })),
              ]}
            />
          </div>

          {window !== null ? (
            <p role="status" className="text-fg-subtle text-sm">
              Showing {formatAbsoluteTime(window.from)} to {formatAbsoluteTime(window.to)}. Queries
              cover at most 90 days at a time.
            </p>
          ) : null}

          {error !== null && !forbidden ? (
            <Alert tone="danger" title="The audit log could not be loaded">
              {errorMessage(error)}
            </Alert>
          ) : null}

          {loading && events.length === 0 ? (
            <div aria-busy="true" aria-label="Loading audit events" className="flex flex-col gap-2">
              {Array.from({ length: 6 }, (_, index) => (
                <Skeleton key={index} className="h-11 w-full rounded-lg" />
              ))}
            </div>
          ) : events.length === 0 ? (
            <EmptyState
              icon={<FileTextIcon />}
              title="Nothing in this window"
              description="No events match these filters in the last 90 days."
            />
          ) : (
            <>
              <TableContainer aria-label="Audit events">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-40">When</TableHead>
                      <TableHead>Actor</TableHead>
                      <TableHead className="w-48">Action</TableHead>
                      <TableHead className="w-24">Outcome</TableHead>
                      <TableHead>Detail</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {events.map((event) => (
                      <TableRow key={event.id}>
                        <TableCell className="text-fg-muted text-sm whitespace-nowrap">
                          <time
                            dateTime={toIsoString(event.createdAt)}
                            title={formatAbsoluteTime(event.createdAt)}
                          >
                            {formatRelativeTime(event.createdAt)}
                          </time>
                        </TableCell>
                        <TableCell>
                          <p className="text-fg truncate text-sm">
                            {event.actorLabel ?? 'Unknown'}
                          </p>
                          {event.ipAddress !== null ? (
                            <p className="text-fg-subtle font-mono text-sm">{event.ipAddress}</p>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <code className="text-fg-muted font-mono text-sm">{event.action}</code>
                        </TableCell>
                        <TableCell>
                          {event.outcome === 'success' ? (
                            <span className="text-fg-muted text-sm">ok</span>
                          ) : (
                            <Badge tone={OUTCOME_TONE[event.outcome] ?? 'neutral'}>
                              {event.outcome}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-fg-muted max-w-64 truncate text-sm">
                          {describeEvent(event)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>

              {nextCursor !== null ? (
                // The sentinel has to be in the document for the observer to
                // watch it, so it carries the "loading" line rather than being
                // swapped for one. The button is the fallback for a browser with
                // no `IntersectionObserver`; see `use-infinite-scroll.ts`.
                <div ref={sentinel} className="flex min-h-10 flex-col items-center gap-2">
                  {pageProblem !== null ? (
                    // Where the reader is: at the end of the rows, looking for
                    // the next ones. An alert at the top of the page would be
                    // a screen away from the gap it is about.
                    <>
                      <p role="status" className="text-danger-text text-sm">
                        Couldn’t load more: {errorMessage(pageProblem)}
                      </p>
                      <Button variant="secondary" onClick={loadMore}>
                        Retry
                      </Button>
                    </>
                  ) : scrollLoads ? (
                    <p role="status" className="text-fg-subtle text-sm">
                      {loadingMore ? 'Loading more events…' : ''}
                    </p>
                  ) : (
                    <Button variant="secondary" loading={loadingMore} onClick={loadMore}>
                      Load more
                    </Button>
                  )}
                </div>
              ) : (
                <p className="text-fg-subtle text-sm">
                  That is every event in this window that matches.
                </p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The members the actor filter can offer, read to a stated horizon.
 *
 * Not `useApiResource`: that hook is one request, and this is up to
 * `ACTOR_MAX_PAGES` of them chained on the cursor the previous answer returned.
 * A failure resolves to an empty list rather than an error state — the filter is
 * a convenience over a log that is perfectly readable without it, and every row
 * already carries the actor it names.
 */
function useFilterableMembers(orgId: string): {
  members: readonly Member[];
  /** Whether there are members past the last page this read. */
  truncated: boolean;
} {
  const [state, setState] = useState<{
    orgId: string;
    members: readonly Member[];
    truncated: boolean;
  }>({ orgId: '', members: [], truncated: false });

  useEffect(() => {
    const controller = new AbortController();

    void (async () => {
      const collected: Member[] = [];
      let cursor: string | null = null;
      let truncated = false;

      try {
        for (let page = 0; page < ACTOR_MAX_PAGES; page += 1) {
          const response: MemberListResponse = await api.get<MemberListResponse>(
            withQuery(apiPath.members(orgId), {
              limit: ACTOR_PAGE_SIZE,
              ...(cursor === null ? {} : { cursor }),
            }),
            { signal: controller.signal },
          );
          collected.push(...response.data);
          cursor = response.nextCursor;
          if (cursor === null) break;
          // The last page allowed, and the server says there is more behind it.
          if (page === ACTOR_MAX_PAGES - 1) truncated = true;
        }
      } catch {
        // Nothing from the thrown value is kept; see `lib/api.ts`.
      }

      if (controller.signal.aborted) return;
      setState({ orgId, members: collected, truncated });
    })();

    return () => controller.abort();
  }, [orgId]);

  // The same guard every other listing on this screen carries: an answer for
  // the organisation you have navigated away from is absent, not stale.
  return state.orgId === orgId
    ? { members: state.members, truncated: state.truncated }
    : { members: [], truncated: false };
}

/**
 * "Who", as a menu of email addresses with a tick beside each.
 *
 * ── Why a menu of checkboxes and not a `Select` ──
 * The other three filters are one-of-many, which is what a `Select` is for.
 * This one is any-of-many: an investigation narrows to the two or three people
 * it is about, and doing that through a single-value control means reading the
 * same window three times and merging it by hand. Radix's `CheckboxItem`
 * already has the semantics — `role="menuitemcheckbox"` with `aria-checked` —
 * and its typeahead makes a long list usable without a search box, because the
 * thing the reader is about to type is an address they already know.
 *
 * The menu stays open on select, because the point of it is to pick more than
 * one. "All users" is not a fourth option but the absence of the other three;
 * it is checked exactly when nothing else is, and choosing it clears them.
 *
 * ── What it lists ──
 * Current members, because those are the people whose addresses can be shown.
 * The log keeps events from users who have since been removed, and those rows
 * are still there, still attributed, and still reachable with no filter on —
 * they are simply not offered as a choice, since there is no list to take them
 * from. A filtered-out name is never silently dropped from the *result*: the
 * filter narrows by id, and an id that no longer belongs to a member is only
 * ever one the reader cannot have selected.
 */
function ActorFilter({
  selected,
  members,
  truncated,
  onChange,
}: {
  selected: readonly string[];
  members: readonly { userId: string; email: string; isYou: boolean }[];
  /** More members exist than were read. Printed, not hidden — see the note. */
  truncated: boolean;
  onChange: (next: readonly string[]) => void;
}) {
  const chosen = useMemo(() => new Set(selected), [selected]);

  // Sorted by address so the menu reads like a directory rather than like the
  // order the API happened to return, with the viewer first: "what did I do" is
  // the single most common reason to open this.
  const listed = useMemo(
    () =>
      [...members].sort((a, b) => {
        if (a.isYou !== b.isYou) return a.isYou ? -1 : 1;
        return a.email.localeCompare(b.email);
      }),
    [members],
  );

  function toggle(userId: string) {
    onChange(chosen.has(userId) ? selected.filter((id) => id !== userId) : [...selected, userId]);
  }

  const label =
    selected.length === 0
      ? 'All users'
      : selected.length === 1
        ? (listed.find((member) => member.userId === selected[0])?.email ?? '1 user')
        : `${selected.length} users`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          className="h-8 w-44 justify-between font-normal"
          aria-label="Filter by user"
        >
          {/* `truncate` with `min-w-0`: an address is as long as somebody's
              employer made it, and it must not push the chevron out of the
              trigger or widen this control past the others. */}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDownIcon aria-hidden="true" className="text-fg-subtle size-4 shrink-0" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="max-h-80 w-72">
        <DropdownMenuCheckboxItem
          checked={selected.length === 0}
          onCheckedChange={() => onChange([])}
          onSelect={(event) => event.preventDefault()}
        >
          All users
        </DropdownMenuCheckboxItem>

        {listed.length === 0 ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Members</DropdownMenuLabel>
            {listed.map((member) => (
              <DropdownMenuCheckboxItem
                key={member.userId}
                checked={chosen.has(member.userId)}
                onCheckedChange={() => toggle(member.userId)}
                // Kept open: picking two addresses should not cost two openings
                // of the same menu.
                onSelect={(event) => event.preventDefault()}
              >
                <span className="min-w-0 flex-1 truncate">{member.email}</span>
                {member.isYou ? <span className="text-fg-subtle text-xs">you</span> : null}
              </DropdownMenuCheckboxItem>
            ))}
          </>
        )}

        {truncated ? (
          // The horizon, said out loud. A menu that silently stops at its own
          // page boundary makes "that person did nothing" and "that person was
          // never offered" look identical, which on an audit screen is the one
          // confusion that matters.
          <>
            <DropdownMenuSeparator />
            <p className="text-fg-subtle px-2 py-1.5 text-sm">
              The first {listed.length} members are listed. Anyone past that is still in the log,
              and their events show with no filter on.
            </p>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: string }[];
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-8 w-44" aria-label={`Filter by ${label.toLowerCase()}`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * One line of context from the metadata the builder recorded. Values here were
 * sanitised and redacted at write time; this only chooses which to surface.
 */
export function describeEvent(event: AuditEvent): string {
  const m = event.metadata;
  const parts: string[] = [];

  if (typeof m['secretName'] === 'string') parts.push(m['secretName']);
  if (typeof m['secretCount'] === 'number') parts.push(`${m['secretCount']} secrets`);
  if (typeof m['targetEmail'] === 'string') parts.push(m['targetEmail']);
  // A custom role: the one a member moved between, or the one defined, edited
  // or deleted — renamed ones read "old → new".
  const customRole = typeof m['customRoleName'] === 'string' ? m['customRoleName'] : null;
  const previousCustomRole =
    typeof m['previousCustomRoleName'] === 'string' ? m['previousCustomRoleName'] : null;
  if (event.action === 'member.custom_role_changed') {
    parts.push(`${previousCustomRole ?? 'no custom role'} → ${customRole ?? 'no custom role'}`);
  } else if (customRole !== null) {
    parts.push(
      previousCustomRole !== null && previousCustomRole !== customRole
        ? `${previousCustomRole} → ${customRole}`
        : customRole,
    );
  } else if (previousCustomRole !== null) {
    // A promotion to owner drops the custom role in the same write
    // (`member.role_changed` carries only the one it cleared).
    parts.push(`${previousCustomRole} → no custom role`);
  }
  if (typeof m['previousRole'] === 'string' && typeof m['newRole'] === 'string') {
    parts.push(`${m['previousRole']} → ${m['newRole']}`);
  } else if (typeof m['newRole'] === 'string') {
    parts.push(`as ${m['newRole']}`);
  }
  if (typeof m['newAccessLevel'] === 'string') {
    parts.push(
      typeof m['previousAccessLevel'] === 'string'
        ? `${m['previousAccessLevel']} → ${m['newAccessLevel']}`
        : m['newAccessLevel'],
    );
  }
  if (typeof m['projectSlug'] === 'string') {
    parts.push(
      typeof m['environmentSlug'] === 'string'
        ? `${m['projectSlug']}/${m['environmentSlug']}`
        : m['projectSlug'],
    );
  }
  if (typeof m['deviceName'] === 'string') parts.push(m['deviceName']);
  describeP19(event, parts);
  // A setting's new value — `sso_required`, the just-in-time opt-in.
  if (typeof m['enabled'] === 'boolean') parts.push(m['enabled'] ? 'switched on' : 'switched off');
  // The owner exemption: how the owner signed in instead of the organisation's
  // identity provider — the one fact the row exists to show.
  if (event.action === 'auth.sso_exemption_used' && typeof m['signInMethod'] === 'string') {
    parts.push(`signed in by ${SIGN_IN_METHOD_WORDS[m['signInMethod']] ?? 'another method'}`);
  }
  // A sign-in held back for the person to confirm: why it was asked, on the
  // `auth.login` of one they confirmed and the `auth.sign_in_declined` of one
  // they did not.
  if (typeof m['confirmation'] === 'string') {
    const why = CONFIRMATION_WORDS[m['confirmation']];
    if (why !== undefined) {
      parts.push(
        event.action === 'auth.sign_in_declined' ? `declined: ${why}` : `confirmed: ${why}`,
      );
    }
  }
  // Payments (P12): what moved, by how much, and what said so.
  const billing = event.action === 'plan.changed' || event.action.startsWith('billing.');
  if (billing) parts.push(...describeBilling(m));
  // A purge says how long the thing had been kept for.
  const purged = event.action.endsWith('.purged');
  if (typeof m['reason'] === 'string' && (event.outcome !== 'success' || billing || purged)) {
    parts.push(m['reason'] === 'removed' ? 'removed from the organisation' : m['reason']);
  }

  return parts.join(' · ');
}

/**
 * The context the P19 records carry (review round 1, L11): an inheritance
 * change, the other end of a link into production, a promotion's source and
 * counts, a restore's instant, which policy changed, a webhook's host and
 * events. Only fields of the shape the builder writes are read; anything else
 * says nothing rather than something wrong.
 */
function describeP19(event: AuditEvent, parts: string[]): void {
  const m = event.metadata;
  const text = (key: string) => (typeof m[key] === 'string' ? (m[key] as string) : null);

  if (event.action === 'environment.parent_changed') {
    const from =
      'previousParentEnvironmentSlug' in m ? text('previousParentEnvironmentSlug') : null;
    const to = 'parentEnvironmentSlug' in m ? text('parentEnvironmentSlug') : null;
    parts.push(`inherits from ${from ?? 'nothing'} → ${to ?? 'nothing'}`);
  }

  const source = text('sourceEnvironmentSlug');
  if (source !== null) {
    const where =
      text('sourceProjectSlug') === null ? source : `${text('sourceProjectSlug')}/${source}`;
    if (event.action === 'environment.link_crosses_protection') {
      parts.push(
        m['reason'] === 'inherited'
          ? `inherits from ${where}, which is not production`
          : `a template reads from ${where}, which is not production`,
      );
    } else {
      parts.push(`from ${where}`);
    }
  }

  const counts = (['created', 'updated', 'deleted'] as const).flatMap((kind) => {
    const value = m[`${kind}Count`];
    return typeof value === 'number' ? [`${value} ${kind}`] : [];
  });
  if (counts.length > 0) parts.push(counts.join(', '));

  const restoredTo = text('restoredTo');
  if (restoredTo !== null) parts.push(`to ${restoredTo}`);

  // The upgrade to end-to-end encryption: what crossed, and what could not.
  if (event.action === 'environment.encryption_upgraded') {
    const number = (key: string) => (typeof m[key] === 'number' ? (m[key] as number) : 0);
    parts.push(
      `${pluralize(number('versionCount'), 'version')} re-encrypted, ` +
        `${pluralize(number('purgedSecretCount'), 'deleted secret')} erased, ` +
        `${pluralize(number('revokedTokenCount'), 'CI token')} revoked`,
    );
  }

  const policy = text('policyName');
  if (policy !== null) parts.push(POLICY_WORDS[policy] ?? policy);

  const host = text('endpointHost');
  if (host !== null) parts.push(host);
  if (Array.isArray(m['eventTypes']) && m['eventTypes'].length > 0) {
    parts.push(m['eventTypes'].filter((type) => typeof type === 'string').join(', '));
  }
}

/** Which policy an `org.policy_changed` or `environment.policy_changed` was about. */
const POLICY_WORDS: Readonly<Record<string, string>> = {
  tokens: 'token policy',
  secrets: 'secret naming and strength policy',
  plaintextExport: 'plaintext export',
  readAlerts: 'new-address read alerts',
};

/**
 * The billing records' metadata as phrases: the plan and interval moved
 * between, the status, the seats, the metered units, the drifted fields, and
 * the provider event or operator behind the change. Provider identifiers are
 * never in this metadata to begin with.
 */
function describeBilling(m: AuditEvent['metadata']): string[] {
  const parts: string[] = [];
  const text = (key: string) => (typeof m[key] === 'string' ? (m[key] as string) : null);
  const number = (key: string) => (typeof m[key] === 'number' ? (m[key] as number) : null);
  const moved = (before: string | number | null, after: string | number) =>
    before !== null && before !== after ? `${before} → ${after}` : String(after);

  const plan = text('plan');
  if (plan !== null) {
    const interval = text('billingInterval');
    const previousInterval = text('previousBillingInterval');
    const label = (name: string, period: string | null) => (period ? `${name} (${period})` : name);
    const before = text('previousPlan');
    parts.push(
      before !== null && (before !== plan || previousInterval !== interval)
        ? `${label(before, previousInterval)} → ${label(plan, interval)}`
        : label(plan, interval),
    );
  }
  const status = text('subscriptionStatus');
  if (status !== null) {
    const before = text('previousSubscriptionStatus');
    if (before !== null && before !== status) parts.push(`${before} → ${status}`);
  }
  const seats = number('seatCount');
  if (seats !== null) parts.push(`${moved(number('previousSeatCount'), seats)} seats`);
  const units = number('unitCount');
  if (units !== null) parts.push(`${units} metered unit${units === 1 ? '' : 's'}`);
  if (Array.isArray(m['driftFields']) && m['driftFields'].length > 0) {
    parts.push(`drift in ${(m['driftFields'] as unknown[]).map(String).join(', ')}`);
  }
  if (text('addonName') !== null) parts.push(`add-on: ${text('addonName')}`);
  const operator = text('operator');
  if (operator !== null) parts.push(`by ${operator}`);
  const from = text('billingEvent');
  if (from !== null) parts.push(`from ${from}`);
  return parts;
}

/** Why a sign-in was held back for confirmation, as a phrase. */
const CONFIRMATION_WORDS: Readonly<Record<string, string>> = {
  organization: 'it came back through an organisation the sign-in did not ask for',
  'not-member': 'single sign-on of an organisation the account was not in',
  'reused-session': 'a sign-in session reused without asking',
};

/** How the audit log's sign-in methods read in a sentence. */
const SIGN_IN_METHOD_WORDS: Readonly<Record<string, string>> = {
  password: 'password',
  oauth: 'Google',
  sso: 'another organisation’s single sign-on',
  magic_auth: 'emailed code',
  passkey: 'passkey',
  other: 'another method',
};
