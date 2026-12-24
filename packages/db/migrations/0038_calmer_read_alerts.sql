-- Calmer new-location read alerts: nearby IPv4 addresses count once, and each
-- owner and admin may stop the email for themselves. (The third change, one
-- digest a day rather than one an hour, is in code alone: `read-alerts.ts`.)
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
--                       settings still list them, the audit log is unchanged,
--                       and the other owners and admins are still mailed. When
--                       every owner and admin of an organisation has it off,
--                       nothing is mailed and the owed sightings are cleared as
--                       if they had been.
--
-- A table rather than a column on `users`: every sign-in and every session
-- lookup reads `users` whole, so a column there would make this migration a
-- precondition of signing in at all. Cascades with the account; an account is
-- soft-deleted, so in practice the row simply stays with it.
--
-- ── environment_read_sightings: an IPv4 address counts as its /24 ──
-- From the build that ships with this migration, a sighting records an IPv4
-- address as its /24 network (203.0.113.5 is recorded as 203.0.113.0/24), as it
-- already recorded an IPv6 address as its /64. One office, one NAT pool, one CI
-- provider's rack is one sighting, rather than one per address. The rows stored
-- until now hold whole addresses, and left that way every device would alert
-- again the first time it read from a neighbouring address after the deploy. So
-- they are rewritten here, in three statements:
--
--   1. Each (environment, principal, /24) group of more than one row is folded
--      into its earliest row: first seen at the earliest, last seen at the
--      latest, labelled as the most recently seen row with a label was, and
--      notified at the earliest time any row of the group was (the network had
--      been told about by then), or still owed if none was.
--   2. The group's other rows are deleted.
--   3. Every IPv4 address left is rewritten as its /24.
--
-- Idempotent: run again, it finds every IPv4 row already a /24 and changes
-- nothing. IPv6 rows are not touched.
--
-- ── Read this before running it ──
-- One new table, and a rewrite of `environment_read_sightings` that deletes the
-- rows it folds (step 2): nothing a person entered, only which networks have
-- read which environment. Apply it BEFORE the build that ships with it: that
-- build reads the new table to choose each digest's recipients, and without it
-- no digest is sent.
--
-- Between this migration and that deploy the old build goes on recording whole
-- IPv4 addresses. Nothing alerts for them: the new build matches a stored whole
-- address as its /24, and the scheduled prune folds such rows the same way as
-- the three statements below (`foldWholeIpv4Sightings`).

CREATE TABLE "user_notification_preferences" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"read_alert_emails" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

ALTER TABLE "user_notification_preferences"
	ADD CONSTRAINT "user_notification_preferences_user_id_users_id_fk"
	FOREIGN KEY ("user_id") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- 1. Fold each group of whole IPv4 addresses in one /24 into its earliest row.
UPDATE "environment_read_sightings" AS "kept"
SET
	"first_seen_at" = "folded"."first_seen_at",
	"last_seen_at" = "folded"."last_seen_at",
	"notified_at" = "folded"."notified_at",
	"principal_label" = "folded"."principal_label"
FROM (
	SELECT
		(array_agg("id" ORDER BY "first_seen_at", "id"))[1] AS "id",
		min("first_seen_at") AS "first_seen_at",
		max("last_seen_at") AS "last_seen_at",
		min("notified_at") AS "notified_at",
		(array_agg("principal_label" ORDER BY "last_seen_at" DESC, "id" DESC)
			FILTER (WHERE "principal_label" IS NOT NULL))[1] AS "principal_label"
	FROM "environment_read_sightings"
	WHERE family("ip_address") = 4
	GROUP BY "environment_id", "principal_kind", "principal_id",
		network(set_masklen("ip_address", 24))
	HAVING count(*) > 1
) AS "folded"
WHERE "kept"."id" = "folded"."id";--> statement-breakpoint

-- 2. Delete the rest of each group: everything but its earliest row.
DELETE FROM "environment_read_sightings" AS "merged"
USING (
	SELECT
		"id",
		row_number() OVER (
			PARTITION BY "environment_id", "principal_kind", "principal_id",
				network(set_masklen("ip_address", 24))
			ORDER BY "first_seen_at", "id"
		) AS "rank"
	FROM "environment_read_sightings"
	WHERE family("ip_address") = 4
) AS "ranked"
WHERE "merged"."id" = "ranked"."id" AND "ranked"."rank" > 1;--> statement-breakpoint

-- 3. Record every IPv4 address left as its /24. One row per group remains, so
-- no two rows can meet on the unique constraint.
UPDATE "environment_read_sightings"
SET "ip_address" = network(set_masklen("ip_address", 24))::inet
WHERE family("ip_address") = 4
	AND "ip_address" <> network(set_masklen("ip_address", 24))::inet;--> statement-breakpoint

-- ── grants ──────────────────────────────────────────────────────────────────
-- A new table is granted nothing automatically (0010 revoked the defaults), so
-- it is granted here, guarded as before for a self-hoster without the role. The
-- rewrite above needs no grant: the application never runs it, except as the
-- prune's fold, which the role's privileges on the sightings table (0032) cover.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'xecret_app_permissions') THEN
		GRANT SELECT, INSERT, UPDATE, DELETE ON user_notification_preferences TO xecret_app_permissions;
	END IF;
END
$$;
