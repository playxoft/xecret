# The dev branch: refreshing it from production

Production runs on the Neon branch **`main`**. Localhost and the staging website run on the
Neon branch **`dev`**, a copy-on-write child of `main`. Both sign in through **WorkOS Staging**,
which shares no users with WorkOS Production.

A fresh `dev` is a full copy of production: every customer, every session, every token hash,
every webhook and every Dodo id. So after every refresh it is trimmed with `npm run db:dev-prune`
to the owner's own workspaces and accounts, and the owner's account is unlinked from its WorkOS
Production identity so the next Staging sign-in adopts it.

## Refreshing it

1. **Reset `dev` from `main`.** In the Neon console: Branches, `dev`, then **Reset from parent**.
   Or with the Neon CLI:

   ```bash
   neon branches reset dev --parent
   ```

   The reset replaces every row on `dev` with `main`'s current data. Its connection details do
   not change, so Phase's `Development` environment keeps working; open connections drop and
   reconnect.

   From this moment until step 3 commits, `dev` holds production's data, sessions and tokens
   included. Do steps 2 and 3 straight away, and do not use localhost or staging in between.

2. **Dry run.** `MIGRATION_DATABASE_URL` in Phase's `Development` environment must point at the
   `dev` branch's **direct** endpoint (the host without `-pooler`), as the owner role. Both
   hosts are on each branch's **Connect** panel in the Neon console.

   ```bash
   phase run --env Development -- npm run db:dev-prune -- \
     --keep-org <playxoft org id> --keep-org <second org id> \
     --keep-user-email rnithin133@gmail.com \
     --unlink-email rnithin133@gmail.com \
     --expect-host <dev endpoint host> --production-host <main endpoint host> \
     --dry-run
   ```

   It does everything inside one transaction, prints every step with its row count and every
   table's count before and after, runs its checks, then rolls back. Read the notes it prints,
   and check that the last lines say every token table is empty.

3. **Commit.** The same command with `--yes` in place of `--dry-run`.

4. **Sign in** on localhost or staging with the same address. WorkOS Staging has its own user
   for that address; the sign-in finds the unlinked account by its verified address and adopts
   it (`packages/db/src/repositories/users.ts`, step 2 of the linking pass). Unlock the vault with
   the same passphrase: the vault, keys and memberships are untouched.

## The guards

Nothing inside the database tells `dev` from `main`: the rows are the same. The endpoint is the
only difference, so the script checks it before it reads or writes anything.

- `--expect-host` and `--production-host` are both required.
- The connection string's host must be exactly `--expect-host`.
- `--expect-host` must not name the same endpoint as `--production-host`. The pooled and direct
  hosts of one endpoint count as the same.
- It prints the target and a summary, and refuses to go further without `--yes` unless it is a
  dry run.

Inside the transaction, before any write, it also refuses a schema whose tables are not exactly
the ones it was written for (migrations 0000 to 0038), a role that does not own the tables, a
`--keep-org` or `--keep-user-email` that matches nothing (a typo would delete what it meant), a
kept organisation whose creator or every active owner would be removed, and an unlink that
would leave an account with no identity (`users_identity_present_check`).

## What it removes, and why

The full table-by-table plan is `TABLE_PLAN` in `packages/db/src/dev-prune/prune.ts`.

- **Every organisation not kept**, with everything that belongs to it, and **every account not
  kept**, with everything that belongs to it.
- **Every session, CLI token, pending CLI sign-in, service token and invitation**, the owner's
  own included. Each of these is a bearer credential stored as a hash, and a hash copied from
  production would authenticate against dev or staging. After the prune `dev` holds no token
  hash at all, so a production session or token (a browser cookie, a CLI token on a laptop, a
  service token in CI) never works on dev. Sign in on dev to get new ones.
- **Every webhook and delivery.** Dev and staging run the delivery job, and a copied webhook
  would send their events to a customer's real endpoint.
- **Every Dodo link.** Kept organisations are taken off their Dodo ids (`detachFromProvider`, as
  `plan:set --over-dodo` does), so no dev job can call Dodo for them, and every checkout, seat
  push, trial, webhook event and licence key record goes. The plan itself stays as data: Playxoft
  keeps its complimentary Team grant.
- **Sign-in throttle rows** (`sign_in_failures`). They are keyed by an HMAC that no row ties to
  an account.

What a kept organisation still needs keeps its row. Where such a row names a removed account
or a service token as its author and the column cannot be null (`projects.created_by`,
environment keys, access grants, secrets and their versions), it is reattributed to the
organisation's creator; nullable author columns are set to null. A key grant **signed** by a
removed account is deleted instead, because nothing can verify it once that account's keys are
gone. A kept account loses an environment only when a removed account was the one who shared
it with them; share it again on dev.

Migration 0020's triggers refuse to delete a retained vault inside its seven-day window. The
script disables those three triggers by name, only on a table where such a row is about to be
deleted, and re-enables them in the same transaction before its checks run.

## What it leaves

- Kept organisations' audit history, whole: audit rows outlive the accounts they name, by design.
- Kept organisations' single sign-on links. They point at WorkOS Production organisations, which
  a Staging deployment ignores; the run prints a note for each, with the WorkOS client it was made with. To test SSO on staging, clear
  them (`workos-environments.md` §3) and then record Staging's client id in `workos_home` on the
  `dev` branch only (§6 there). Never run that against `main`.

## When the schema changes

The script refuses a database with a table it does not know, so a migration that adds one stops
the next refresh until somebody decides what the prune does with it: add the table to
`TABLE_PLAN` and to the deletes in `packages/db/src/dev-prune/prune.ts`, and to the seed in
`prune.test.ts`, which fails while any table is left empty.
