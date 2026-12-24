---
title: Policies and new-address read alerts
navTitle: Policies and alerts
description: Require IP allowlists and short lifetimes on tokens, enforce secret naming and strength rules, disable plaintext export, and get told when a new address reads production.
keywords: [secret policy, token ip allowlist, token expiry policy, disable env export, read alerts, secret entropy rules]
updated: 2026-12-24
---

Rules an organisation sets for itself, and a notification it can ask for. Each
is off until somebody turns it on.

## The rule every policy follows

The plan decides who may **turn a policy on or tighten it**. Once on, it is
enforced whatever the plan says next: a downgrade never switches a security
control off, because somebody may be relying on it. Loosening a policy, or
switching it off, never needs a plan.

No policy ever stops a build from running: `xecret run`, on a laptop or in CI,
works tomorrow if it worked yesterday, whatever was decided in between. The one
policy that refuses a read is [disabling plaintext
export](#disabling-plaintext-export), and only for the commands whose whole job
is to write the values into a file: `pull`, `export` and the dashboard's
download.

One more guard rail sits beside the policies, though it is not one you switch
on: production reading values from an environment that is not production (by
inheriting from it, or through a template) must be confirmed, because it lets
the source's writers change what production reads. See
[Production reading from elsewhere](references.md#production-reading-from-elsewhere).

## Token policy

*Organisation settings → Policies → Token policy*, owners and admins, Pro and above.

| Rule | Effect |
|---|---|
| Require an IP allowlist | A new service token is refused unless it names the addresses it may be used from |
| Cap token lifetime | A new service token must expire within the cap, and a new `xecret login` is issued with the cap as its expiry |

The rules apply when a token is **minted**, never when one is used: turning the
policy on must not break every pipeline at once. Tokens minted before it keep
working, and the token list marks the ones outside the policy so you can replace
them deliberately. Setting an allowlist or an expiry on an individual token has
always been available on every plan, and still is.

## Secret naming and strength {#secret-naming-and-strength}

*Organisation settings → Policies → Secret naming and strength*, owners and admins,
Team and above. It ships with a sensible default ruleset, switched off:

| Rule | Default |
|---|---|
| Names must match | `[A-Z][A-Z0-9_]*`, matching the whole name |
| Minimum entropy | 64 bits, for names containing `SECRET`, `PASSWORD`, `PASSWD`, `TOKEN`, `PRIVATE_KEY` or `API_KEY` |
| Forbidden words | `changeme`, `password`, `letmein`, `default`, `123456`, in any case |

The policy can apply to every environment or only to production ones.

**The name rule** is enforced by the server on every write that introduces a
name (a create, a rename, an import, a promotion), whatever client sent it.
Because the server runs it on every such write, a pattern is refused when it is
saved if it could make one check slow: a repeated group that itself repeats,
like `(A+)+`, or more than two repeated parts in a row, like `A*B*C*`. Both can
almost always be written as a single class: `[ABC]*`.

**The value rules** need the value, which the server never sees in an
end-to-end encrypted environment. The dashboard, `xecret secrets set` and
`xecret import` apply them before encrypting, from one implementation and one
set of shared test fixtures, so they accept and refuse the same values; in a
server-side-encrypted environment the server enforces them as well. A modified
client could skip them, and this page does not pretend otherwise: they are a
guard rail for honest mistakes, not a boundary against a member who means to get
round them.

A [template](references.md)'s text is not a credential of its own, so it is
read differently: the entropy rule is not asked of it, and the forbidden words
are looked for in its literal text only: `postgres://app:${DB_PASSWORD}@db`
does not contain the word "password", because `DB_PASSWORD` is a reference's
name. The secrets a template names are held to the rules where they are
written.

**If the policy cannot be read**, a client refuses the write rather than
skipping the rules, and says so: the dashboard while the policy is loading or
after it failed to load, the CLI when the request fails. Only a server too old
to have policies at all is treated as having none. A write that carries no
value (a rename, a note) is unaffected, because the server checks the name
rule itself.

Existing names and values that break the rules are **warnings** in the dashboard,
never errors. A policy adopted today is not a reason to make yesterday's value
unreadable.

Entropy is estimated as the value's length times the Shannon entropy of its own
characters: a 32-character random token scores about 150 bits, `password1`
about 27. It rewards length and variety and is easy to explain, which matters
more for a rule people have to satisfy than precision does.

## Disabling plaintext export {#disabling-plaintext-export}

*Environment settings → Policy → Plaintext export*, owners and admins, Team and above.

With export disabled, `xecret pull`, `xecret export` and the dashboard's
download refuse for that environment, naming the policy and who can change it.
`xecret run` is never affected: it puts values into a process without writing
them anywhere, which is the habit this policy exists to encourage.

The setting follows the **values**, wherever they are read from. A `pull` of
staging that [inherits](references.md#inheritance) from production, or whose
template reaches `${production.DB_PASSWORD}`, writes production's values to a
file, so it is refused when production disables export, and the refusal names
production, whose admins can change it. An environment that is only walked
through to reach a reference, and contributes no value of its own, does not
count. The dashboard's download of an environment's own values is decided by
that environment alone, because nothing else is in it.

What it can and cannot do, plainly: anybody who may read a value can still write
it down, because they hold it in plaintext the moment they read it. What the policy
removes is the one-command route from a vault to an unencrypted file on a
laptop, which is how most leaked `.env` files begin.

## New-address read alerts

*Environment settings → Policy → Read alerts*, Pro and above.

The first time an environment is read from a network (or by a device) that
has not read it before, the organisation's owners and admins are emailed. A CLI
login and a CI token each count as a device; a browser counts as its person.

- **Nearby addresses count once.** An IPv4 address counts as its /24 network,
  so 203.0.113.5 and 203.0.113.9 are both `203.0.113.0/24`: one office, one NAT
  gateway or one CI provider's rack is one location, not one per address. An
  IPv6 address counts as its /64, so a laptop's rotating privacy addresses are
  one location too. The network is what is stored and what the email shows,
  never the full address.
- **On by default for production**, off elsewhere. Each environment can be
  switched either way, or back to the default.
- **A read is a read of every environment it draws values from.** A pull of
  staging that inherits from production, or whose template reaches
  `${production.DB_PASSWORD}`, is noted as a read of production under
  production's setting, and of staging under staging's.
- **One email a day, at most**, per organisation. The first new location after a
  quiet day is emailed straight away. Everything seen after that waits for the
  next daily digest, so a CI fleet on rotating addresses produces one email a
  day listing them, never one per runner. Digests are sent by a scheduled run,
  currently twice a day (10:17 and 22:17 UTC), so what waits for one can arrive
  up to a day and a half after the read.
- **Each owner and admin can switch the email off for themselves**, under
  *Account settings → Notifications → Email me about new read locations*. It is
  on by default. Switching it off stops the email for that person only: reads
  are still recorded and listed in the environment's settings, and the other
  owners and admins are still emailed. If every one of them has switched it off,
  no email is sent at all.
- **Recorded after the response.** A read is never slower, and never refused, for
  being noted.

The environment's settings list its recent new locations, whether or not mail
reached anybody, and mark each one nobody was emailed about "Not emailed". To
stop the alerts for an environment altogether, switch them off there. If the
plan stops including alerts, nothing is recorded or sent until it does again.

## Next

- [Teams, roles and access](../guides/teams.md): who may change these.
- [Service tokens](../api/tokens.md): the credentials the token policy governs.
- [The audit log](../security/audit-log.md): `org.policy_changed` and `environment.policy_changed`.
