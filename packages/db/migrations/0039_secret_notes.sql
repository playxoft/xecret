-- Secret Notes: a Notion-style notebook for backup codes, recovery phrases,
-- bank details and every other secret a person keeps, end-to-end encrypted.
--
-- ── What the server holds ──
-- Ciphertext, sizes, dates and the shape of the tree. Every title, body,
-- picture and attachment is encrypted in the browser before it is sent
-- (spec §2.2 types 14–20). The one exception is the one a person asks for: a
-- notebook kept *recoverable* has its notebook key escrowed here under the
-- Root KEK, so a vault reset does not lose it. A notebook kept *private* has no
-- such copy, and switching to private deletes it and re-keys every page.
--
-- ── The tables ──
--   note_notebooks         one per person: their notebook key, sealed to them,
--                          and — when recoverable — its escrow copy.
--   note_org_settings      one per organisation that uses shared notes: whether
--                          its page keys are escrowed, and whether one-time links
--                          may be made from its pages.
--   note_pages             every page, personal (owner_user_id) or an
--                          organisation's (org_id), never both.
--   note_page_grants       who an organisation's page is shared with, and the page
--                          key sealed to each of them.
--   note_files             the encrypted pictures and attachments, held in R2 at
--                          `files/<id>`; the row is what the quota counts.
--   note_versions          a page's earlier versions, held in R2 at
--                          `versions/<id>`.
--   note_share_links       one-time links, their payload in R2 at `shares/<id>`.
--   note_object_deletions  R2 objects whose rows are gone, waiting for the
--                          scheduled purge to delete them.
--
-- ── Why a deletion queue, filled by triggers ──
-- A file row disappears by many roads: a page purged from the Trash, an account
-- or an organisation deleted, a cascade from any of them. Each of those would
-- otherwise have to remember to delete an object in another system first, and
-- the one that forgot would leave encrypted bytes in R2 for ever with nothing
-- pointing at them. A trigger on the row's delete cannot be forgotten: it runs
-- whichever road deleted the row, inside the same transaction, so a rolled-back
-- delete queues nothing.
--
-- ── Read this before running it ──
-- Additive only: new tables and their triggers, nothing existing touched. Safe
-- to apply while the build before it is live, which reads none of it.

CREATE TABLE "note_notebooks" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"recovery_mode" text NOT NULL,
	"key_version" integer DEFAULT 1 NOT NULL,
	-- `xk2.x25519.` (type 14): the notebook key at `key_version`, sealed to
	-- `sealed_to`. When `sealed_to` is no longer the account's public key the
	-- vault was reset, and the box opens for nobody until it is sealed again.
	"sealed_key" bytea NOT NULL,
	"sealed_to" bytea NOT NULL,
	-- While a switch to private is re-keying the pages: the generation being
	-- retired, kept until no page is wrapped under it, so an interrupted re-key
	-- resumes instead of losing the pages it had not reached.
	"previous_key_version" integer,
	"previous_sealed_key" bytea,
	"previous_sealed_to" bytea,
	-- The escrow copy, present exactly when the notebook is recoverable: the
	-- notebook key under the Root KEK (`userEscrowAad`).
	"escrow_ciphertext" bytea,
	"escrow_iv" bytea,
	"escrow_root_key_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_notebooks_mode_check" CHECK ("recovery_mode" in ('recoverable', 'private')),
	CONSTRAINT "note_notebooks_version_check" CHECK ("key_version" >= 1),
	CONSTRAINT "note_notebooks_sealed_to_check" CHECK (octet_length("sealed_to") = 32),
	-- Recoverable means there is an escrow copy, and private means there is not:
	-- the column a person's choice is stored in, and the column that makes it
	-- true, can never disagree.
	CONSTRAINT "note_notebooks_escrow_check" CHECK (
		("recovery_mode" = 'recoverable') = ("escrow_ciphertext" is not null)
		and ("escrow_ciphertext" is null) = ("escrow_iv" is null)
		and ("escrow_iv" is null) = ("escrow_root_key_version" is null)
	),
	CONSTRAINT "note_notebooks_previous_check" CHECK (
		("previous_key_version" is null) = ("previous_sealed_key" is null)
		and ("previous_sealed_key" is null) = ("previous_sealed_to" is null)
		and ("previous_key_version" is null or "previous_key_version" < "key_version")
		and ("previous_sealed_to" is null or octet_length("previous_sealed_to") = 32)
	),
	-- A recoverable notebook is never mid re-key: the escrow copy is of the
	-- current generation only, and pages still under the previous one would be
	-- the ones a reset lost.
	CONSTRAINT "note_notebooks_rekey_mode_check" CHECK (
		"previous_key_version" is null or "recovery_mode" = 'private'
	)
);--> statement-breakpoint

ALTER TABLE "note_notebooks"
	ADD CONSTRAINT "note_notebooks_user_id_users_id_fk"
	FOREIGN KEY ("user_id") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

CREATE TABLE "note_org_settings" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"recovery_mode" text NOT NULL,
	"allow_share_links" boolean DEFAULT true NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_org_settings_mode_check" CHECK ("recovery_mode" in ('recoverable', 'private'))
);--> statement-breakpoint

ALTER TABLE "note_org_settings"
	ADD CONSTRAINT "note_org_settings_org_id_organizations_id_fk"
	FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_org_settings"
	ADD CONSTRAINT "note_org_settings_updated_by_users_id_fk"
	FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE TABLE "note_pages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_user_id" uuid,
	"org_id" uuid,
	"created_by" uuid,
	-- A page holds writing; a folder holds pages and other folders, five deep at
	-- most (enforced where they are created and moved). A folder's name and
	-- colour are its encrypted title, and its body is an empty document. Only
	-- pages count towards the plan's page ceiling.
	"kind" text DEFAULT 'page' NOT NULL,
	-- The tree: a page's or folder's parent is always a folder. One whose parent
	-- is gone, or is in the Trash while it is not, is shown at the top level;
	-- nothing here has to be rewritten for that.
	"parent_id" uuid,
	"position" double precision DEFAULT 0 NOT NULL,
	-- The page key's generation, bound into the AAD of its title and body.
	"key_version" integer DEFAULT 1 NOT NULL,
	-- Personal pages only: the page key wrapped under the notebook key
	-- (`xk2.gcm.`, type 15) and the notebook-key generation that wraps it.
	"notebook_key_version" integer,
	"wrapped_key" bytea,
	-- `xk2.gcm.` (types 17–18) under the page key.
	"enc_title" bytea NOT NULL,
	"enc_body" bytea NOT NULL,
	-- Moves on every save of the title or body; a save names the revision it
	-- was made from, so two tabs never overwrite each other unawares.
	"revision" integer DEFAULT 1 NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	-- "Ask for my passphrase again before opening this page." A client-side
	-- gate, stored so it follows the page to every device.
	"relock" boolean DEFAULT false NOT NULL,
	-- Organisation pages only, while the organisation keeps its notes
	-- recoverable: the page key under the organisation's master key
	-- (`orgValueAad`, purpose `note-page-key`).
	"escrow_ciphertext" bytea,
	"escrow_iv" bytea,
	"escrow_key_version" integer,
	-- Organisation pages only: a member lost access, or the organisation
	-- switched to private, and the next client that can open the page must give
	-- it a new key before anything else is saved to it.
	"rekey_due" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_pages_owner_check" CHECK (("owner_user_id" is null) <> ("org_id" is null)),
	CONSTRAINT "note_pages_kind_check" CHECK ("kind" in ('page', 'folder')),
	CONSTRAINT "note_pages_personal_key_check" CHECK (
		"owner_user_id" is null
		or ("wrapped_key" is not null and "notebook_key_version" is not null
			and "escrow_ciphertext" is null and not "rekey_due")
	),
	CONSTRAINT "note_pages_org_key_check" CHECK (
		"org_id" is null or ("wrapped_key" is null and "notebook_key_version" is null)
	),
	CONSTRAINT "note_pages_escrow_check" CHECK (
		("escrow_ciphertext" is null) = ("escrow_iv" is null)
		and ("escrow_iv" is null) = ("escrow_key_version" is null)
	),
	CONSTRAINT "note_pages_version_check" CHECK ("key_version" >= 1 and "revision" >= 1),
	CONSTRAINT "note_pages_parent_check" CHECK ("parent_id" is null or "parent_id" <> "id")
);--> statement-breakpoint

ALTER TABLE "note_pages"
	ADD CONSTRAINT "note_pages_owner_user_id_users_id_fk"
	FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_pages"
	ADD CONSTRAINT "note_pages_org_id_organizations_id_fk"
	FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_pages"
	ADD CONSTRAINT "note_pages_created_by_users_id_fk"
	FOREIGN KEY ("created_by") REFERENCES "public"."users"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_pages"
	ADD CONSTRAINT "note_pages_deleted_by_users_id_fk"
	FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_pages"
	ADD CONSTRAINT "note_pages_parent_id_note_pages_id_fk"
	FOREIGN KEY ("parent_id") REFERENCES "public"."note_pages"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "note_pages_owner_idx"
	ON "note_pages" USING btree ("owner_user_id", "deleted_at");--> statement-breakpoint

CREATE INDEX "note_pages_org_idx"
	ON "note_pages" USING btree ("org_id", "deleted_at");--> statement-breakpoint

CREATE INDEX "note_pages_parent_idx" ON "note_pages" USING btree ("parent_id");--> statement-breakpoint

-- The purge's sweep of the Trash.
CREATE INDEX "note_pages_trash_idx"
	ON "note_pages" USING btree ("deleted_at") WHERE "deleted_at" is not null;--> statement-breakpoint

CREATE TABLE "note_page_grants" (
	"page_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	-- manager: may share, unshare and delete the page; editor: may change it;
	-- viewer: may read it. The member who made the page is its first manager.
	"role" text NOT NULL,
	"key_version" integer NOT NULL,
	-- `xk2.x25519.` (type 16), or null while access is granted but no key has
	-- been sealed to the member yet — after a vault reset, until somebody who
	-- can open the page seals it again, or the server does from escrow.
	"sealed_key" bytea,
	"sealed_to" bytea,
	"granted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_page_grants_pk" PRIMARY KEY ("page_id", "user_id"),
	CONSTRAINT "note_page_grants_role_check" CHECK ("role" in ('manager', 'editor', 'viewer')),
	CONSTRAINT "note_page_grants_sealed_check" CHECK (
		("sealed_key" is null) = ("sealed_to" is null)
		and ("sealed_to" is null or octet_length("sealed_to") = 32)
	)
);--> statement-breakpoint

ALTER TABLE "note_page_grants"
	ADD CONSTRAINT "note_page_grants_page_id_note_pages_id_fk"
	FOREIGN KEY ("page_id") REFERENCES "public"."note_pages"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_page_grants"
	ADD CONSTRAINT "note_page_grants_user_id_users_id_fk"
	FOREIGN KEY ("user_id") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_page_grants"
	ADD CONSTRAINT "note_page_grants_granted_by_users_id_fk"
	FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "note_page_grants_user_idx" ON "note_page_grants" USING btree ("user_id");--> statement-breakpoint

CREATE TABLE "note_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"page_id" uuid NOT NULL,
	"owner_user_id" uuid,
	"org_id" uuid,
	"kind" text NOT NULL,
	-- The stored object's size, ciphertext and all: what the quota counts.
	"size_bytes" integer NOT NULL,
	-- Whether the page's last save named this file. A file uploaded and never
	-- saved, or taken out of the page, is purged a day after it stopped being
	-- named.
	"referenced" boolean DEFAULT false NOT NULL,
	"unreferenced_since" timestamp with time zone DEFAULT now(),
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_files_owner_check" CHECK (("owner_user_id" is null) <> ("org_id" is null)),
	CONSTRAINT "note_files_kind_check" CHECK ("kind" in ('image', 'attachment')),
	CONSTRAINT "note_files_size_check" CHECK ("size_bytes" > 0),
	CONSTRAINT "note_files_reference_check" CHECK ("referenced" = ("unreferenced_since" is null))
);--> statement-breakpoint

ALTER TABLE "note_files"
	ADD CONSTRAINT "note_files_page_id_note_pages_id_fk"
	FOREIGN KEY ("page_id") REFERENCES "public"."note_pages"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_files"
	ADD CONSTRAINT "note_files_owner_user_id_users_id_fk"
	FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_files"
	ADD CONSTRAINT "note_files_org_id_organizations_id_fk"
	FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_files"
	ADD CONSTRAINT "note_files_created_by_users_id_fk"
	FOREIGN KEY ("created_by") REFERENCES "public"."users"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "note_files_page_idx" ON "note_files" USING btree ("page_id");--> statement-breakpoint
CREATE INDEX "note_files_owner_idx" ON "note_files" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "note_files_org_idx" ON "note_files" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "note_files_unreferenced_idx"
	ON "note_files" USING btree ("unreferenced_since") WHERE "referenced" = false;--> statement-breakpoint

CREATE TABLE "note_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"page_id" uuid NOT NULL,
	-- The page-key generation its title and body were encrypted under. A re-key
	-- deletes the page's versions: their key is gone with the old generation.
	"key_version" integer NOT NULL,
	"revision" integer NOT NULL,
	"size_bytes" integer NOT NULL,
	-- The files the page named when this version was taken. The purge keeps a
	-- file any kept version names, so restoring the version brings it back.
	"file_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

ALTER TABLE "note_versions"
	ADD CONSTRAINT "note_versions_page_id_note_pages_id_fk"
	FOREIGN KEY ("page_id") REFERENCES "public"."note_pages"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_versions"
	ADD CONSTRAINT "note_versions_created_by_users_id_fk"
	FOREIGN KEY ("created_by") REFERENCES "public"."users"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "note_versions_page_idx"
	ON "note_versions" USING btree ("page_id", "created_at" DESC);--> statement-breakpoint

CREATE TABLE "note_share_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_by" uuid NOT NULL,
	-- The organisation whose page was shared, so its policy can refuse, and so
	-- the link goes when the organisation does. Null for a personal page.
	"org_id" uuid,
	"page_id" uuid,
	"size_bytes" integer NOT NULL,
	-- The Argon2id salt of the link's passcode, when it has one. The passcode
	-- itself never reaches this server: it is half of the payload key.
	"passcode_salt" bytea,
	-- SHA-256 of the link verifier (`xecret.v2.share-link-verifier` of the
	-- fragment's secret alone), which only somebody holding the whole link can
	-- derive. Checked before anything else, and a wrong one costs nothing but a
	-- rate-limited request: somebody with the link's id and not its fragment —
	-- a crawler, a preview bot, a guesser — can neither open nor use it up.
	"open_verifier_hash" bytea NOT NULL,
	-- SHA-256 of the passcode verifier (the same branch over the secret and the
	-- passcode's Argon2id output), when the link has a passcode. A wrong one
	-- counts against `failed_attempts`, and the fifth ends the link.
	"passcode_verifier_hash" bytea,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"max_views" integer NOT NULL,
	"view_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	-- When the last permitted view happened.
	"consumed_at" timestamp with time zone,
	"last_viewed_at" timestamp with time zone,
	-- When the payload left R2: used up, revoked, or expired. The row stays a
	-- while after, so its maker can see that it was opened, and when.
	"payload_deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_share_links_views_check" CHECK (
		"max_views" between 1 and 10 and "view_count" between 0 and "max_views"
	),
	CONSTRAINT "note_share_links_size_check" CHECK ("size_bytes" > 0),
	CONSTRAINT "note_share_links_salt_check" CHECK (
		"passcode_salt" is null or octet_length("passcode_salt") = 16
	),
	CONSTRAINT "note_share_links_verifier_check" CHECK (
		octet_length("open_verifier_hash") = 32
		and ("passcode_verifier_hash" is null) = ("passcode_salt" is null)
		and ("passcode_verifier_hash" is null or octet_length("passcode_verifier_hash") = 32)
	),
	CONSTRAINT "note_share_links_attempts_check" CHECK ("failed_attempts" >= 0)
);--> statement-breakpoint

ALTER TABLE "note_share_links"
	ADD CONSTRAINT "note_share_links_created_by_users_id_fk"
	FOREIGN KEY ("created_by") REFERENCES "public"."users"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_share_links"
	ADD CONSTRAINT "note_share_links_org_id_organizations_id_fk"
	FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id")
	ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "note_share_links"
	ADD CONSTRAINT "note_share_links_page_id_note_pages_id_fk"
	FOREIGN KEY ("page_id") REFERENCES "public"."note_pages"("id")
	ON DELETE set null ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "note_share_links_creator_idx"
	ON "note_share_links" USING btree ("created_by", "created_at" DESC);--> statement-breakpoint
CREATE INDEX "note_share_links_expiry_idx" ON "note_share_links" USING btree ("expires_at");--> statement-breakpoint

CREATE TABLE "note_object_deletions" (
	"object_key" text PRIMARY KEY NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

-- The search path pinned, and the table schema-qualified, for the reason 0020
-- gives its trigger functions: a function that runs on another role's write
-- resolves names in that role's path unless told otherwise.
CREATE FUNCTION "note_queue_object_deletion"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
	INSERT INTO public.note_object_deletions (object_key)
	VALUES (TG_ARGV[0] || '/' || OLD.id::text)
	ON CONFLICT (object_key) DO NOTHING;
	RETURN OLD;
END;
$$;--> statement-breakpoint

CREATE TRIGGER "note_files_queue_object_deletion"
	AFTER DELETE ON "note_files"
	FOR EACH ROW EXECUTE FUNCTION note_queue_object_deletion('files');--> statement-breakpoint

CREATE TRIGGER "note_versions_queue_object_deletion"
	AFTER DELETE ON "note_versions"
	FOR EACH ROW EXECUTE FUNCTION note_queue_object_deletion('versions');--> statement-breakpoint

CREATE TRIGGER "note_share_links_queue_object_deletion"
	AFTER DELETE ON "note_share_links"
	FOR EACH ROW EXECUTE FUNCTION note_queue_object_deletion('shares');--> statement-breakpoint

-- ── grants ──────────────────────────────────────────────────────────────────
-- New tables are granted nothing automatically (0010 revoked the defaults).
-- Guarded, as before, for a self-hoster without the least-privilege role.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'xecret_app_permissions') THEN
		GRANT SELECT, INSERT, UPDATE, DELETE ON
			note_notebooks, note_org_settings, note_pages, note_page_grants, note_files,
			note_versions, note_share_links, note_object_deletions
		TO xecret_app_permissions;
	END IF;
END
$$;
