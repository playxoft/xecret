-- Calmer new-location read alerts: each owner and admin may stop the email for
-- themselves, and a sighting cleared without anybody being emailed says so.
-- (The other two changes need no schema: one digest a day rather than one an
-- hour, and an IPv4 address counted as its /24, are in code alone, in
-- `read-alerts.ts` and `recordReadSighting`.)
--
-- ── user_notification_preferences: "Email me about new read locations" ──
-- One row per account that has changed a notification setting. No row is every
-- default, the same rule `org_policies` keeps (0031), so nobody needs a row
-- written for them and every existing account starts with the email on.
--
--   read_alert_emails   whether the read-alert digest of each organisation the
--                       account owns or administers is mailed to it. On by
--                       default. Off stops the mail for this person alone:
--                       sightings are still recorded, each environment's policy
--                       settings still list them, reads are audited as before,
--                       and the other owners and admins are still mailed. When
--                       every owner and admin of an organisation has it off,
--                       nothing is mailed.
--
-- A table rather than a column on `users`: every sign-in and every session
-- lookup reads `users` whole, so a column there would make this migration a
-- precondition of signing in at all. Cascades with the account; an account is
-- soft-deleted, so in practice the row simply stays with it.
--
-- ── environment_read_sightings.emailed ──
-- Whether the alert that covered a sighting reached anybody's inbox:
--
--   null    still owed (`notified_at` null), or covered before this migration,
--           when nothing recorded the difference; shown as sent, as before.
--   true    a digest listing it was sent to at least one owner or admin.
--   false   cleared without an email: nobody had the email on, the
--           deployment sends no mail, every send failed, or the plan no longer
--           includes the alert. The environment's settings say "Not emailed".
--
-- ── What this migration does not do ──
-- It rewrites no sighting. The IPv4 addresses stored whole until now stay
-- whole here, on purpose: the build before this one matches a sighting by
-- exact address, so rows rewritten to their /24 under it would make every
-- device it had already seen new again, and alert every owner and admin on
-- the next read. The build after this one treats a stored whole address as
-- the /24 it lies in (`recordReadSighting`, with `<<=`), and its scheduled
-- prune folds such rows into their /24 (`foldWholeIpv4Sightings`), so the rows
-- change only once that build is live.
--
-- ── Read this before running it ──
-- Additive only: one new table, and one nullable column with no default on
-- `environment_read_sightings`, which the build before this one neither reads
-- nor writes by name. Safe to apply while that build is live, and it must be
-- applied BEFORE the build after it is deployed: that build chooses each
-- digest's recipients through the new table and writes the new column.
--
-- Adding the column takes `environment_read_sightings` exclusively for a
-- moment. `lock_timeout` bounds the wait behind a long transaction at five
-- seconds; past it the migration fails, rolls back whole, and is simply run
-- again. `SET LOCAL`, and reset at the end, so later migrations applied in the
-- same run are unaffected.

CREATE TABLE "user_notification_preferences" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"read_alert_emails" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

ALTER TABLE "user_notification_preferences"
	ADD CONSTRAINT "user_notification_preferences_user_id_users_id_fk"
	FOREIGN KEY ("user_id") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

ALTER TABLE "environment_read_sightings" ADD COLUMN "emailed" boolean;--> statement-breakpoint

SET LOCAL lock_timeout TO DEFAULT;--> statement-breakpoint

-- ── grants ──────────────────────────────────────────────────────────────────
-- A new table is granted nothing automatically (0010 revoked the defaults), so
-- it is granted here, guarded as before for a self-hoster without the role.
-- The new column inherits the table-wide privileges on
-- `environment_read_sightings` (0032), which is also what lets the prune fold
-- whole addresses into their /24.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'xecret_app_permissions') THEN
		GRANT SELECT, INSERT, UPDATE, DELETE ON user_notification_preferences TO xecret_app_permissions;
	END IF;
END
$$;
