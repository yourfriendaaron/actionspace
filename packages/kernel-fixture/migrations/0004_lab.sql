-- The fixture's `lab` app (journey J2): papers assigned to the fleet's
-- agents, the repositories a deposit may go to, the GPU allocations a
-- reproduction holds, the run notes an agent owns, the deposit requests
-- filed, the acts an agent staged for a person, and the relationship rows
-- that decide who sees a paper or an allocation (`AUTHZ-10`). The journey
-- runs these in memory (`src/capabilities/lab/store.ts`); this is their
-- layout in PostgreSQL. A paper's own rows, its relationship rows among
-- them, go with it; a repository a paper or deposit names stays.
CREATE SCHEMA IF NOT EXISTS "lab";

CREATE TABLE "lab"."repository" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL
);

CREATE TABLE "lab"."paper" (
	"id" text PRIMARY KEY NOT NULL,
	"reference" text NOT NULL,
	"title" text NOT NULL,
	"doi" text NOT NULL,
	"licence" text NOT NULL,
	-- The cloud agent the paper is assigned to: the field its record-change route reads.
	"assigned_agent_id" text NOT NULL,
	"repository_id" text NOT NULL REFERENCES "lab"."repository" ("id") ON DELETE RESTRICT,
	"bundles" jsonb NOT NULL,
	"dataset" jsonb NOT NULL,
	"allocation_id" text NOT NULL,
	-- `CAP-22`: bumped on every write; it keys the paper's record-change trigger.
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "lab"."gpu_allocation" (
	"id" text PRIMARY KEY NOT NULL,
	"paper_id" text NOT NULL REFERENCES "lab"."paper" ("id") ON DELETE CASCADE,
	"rate_micro_per_day" bigint NOT NULL CHECK ("rate_micro_per_day" >= 0),
	"state" text DEFAULT 'open' NOT NULL CHECK ("state" IN ('open', 'held', 'released')),
	"holder_sub" text,
	"days" integer DEFAULT 0 NOT NULL,
	"ends_at" timestamp with time zone,
	-- `CAP-22`: a release names the version it read and never overwrites a newer one.
	"version" integer DEFAULT 1 NOT NULL
);

CREATE TABLE "lab"."run_note" (
	"id" text PRIMARY KEY NOT NULL,
	"paper_id" text NOT NULL REFERENCES "lab"."paper" ("id") ON DELETE CASCADE,
	-- `CAP-19` owner form: the agent that ran it.
	"owner_sub" text NOT NULL,
	"exit" integer NOT NULL,
	"pruned" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "lab"."deposit_request" (
	"id" text PRIMARY KEY NOT NULL,
	"paper_id" text NOT NULL REFERENCES "lab"."paper" ("id") ON DELETE CASCADE,
	"repository_id" text NOT NULL REFERENCES "lab"."repository" ("id") ON DELETE RESTRICT,
	-- The paper fields released, copied from the paper record.
	"slots" jsonb NOT NULL,
	"filed_by" text NOT NULL,
	"filed_at" timestamp with time zone DEFAULT now() NOT NULL,
	-- One deposit request per paper: a second filing answers the first.
	CONSTRAINT "uq_lab_deposit_request_paper" UNIQUE ("paper_id")
);

-- An outward act an agent staged for a person instead of doing (`CAP-30c`):
-- confirming it runs `input` as it stands; one open per act and paper.
CREATE TABLE "lab"."staged_act" (
	"id" text PRIMARY KEY NOT NULL,
	"capability" text NOT NULL CHECK ("capability" IN ('file_deposit_request', 'reserve_gpu_allocation')),
	"paper_id" text NOT NULL REFERENCES "lab"."paper" ("id") ON DELETE CASCADE,
	"input" jsonb NOT NULL,
	-- `SEC-21e`: the version of the act its confirmer was shown.
	"payload_hash" text NOT NULL,
	"rendered" text NOT NULL,
	"recipient_sub" text NOT NULL,
	"requester_sub" text NOT NULL,
	"agent_sub" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'staged' NOT NULL CHECK ("status" IN ('staged', 'confirmed', 'refused', 'lapsed')),
	"staged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"settled_by" text
);

CREATE UNIQUE INDEX "uq_lab_staged_act_open" ON "lab"."staged_act" ("paper_id", "capability") WHERE "status" = 'staged';

CREATE TABLE "lab"."relation" (
	"resource" text NOT NULL,
	"id" text NOT NULL,
	"relation" text NOT NULL,
	"subject_sub" text NOT NULL,
	PRIMARY KEY ("resource", "id", "relation", "subject_sub")
);

-- `DATA-10`: an index leads every foreign key.
CREATE INDEX "ix_lab_paper_repository" ON "lab"."paper" ("repository_id");
CREATE INDEX "ix_lab_gpu_allocation_paper" ON "lab"."gpu_allocation" ("paper_id");
CREATE INDEX "ix_lab_run_note_paper" ON "lab"."run_note" ("paper_id");
CREATE INDEX "ix_lab_deposit_request_repository" ON "lab"."deposit_request" ("repository_id");
CREATE INDEX "ix_lab_staged_act_paper" ON "lab"."staged_act" ("paper_id");

-- A paper's and an allocation's relationship rows go with the record: the
-- relation table names its record by resource type and id, so no foreign key
-- can cascade to it.
CREATE FUNCTION "lab"."delete_relations"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM "lab"."relation" WHERE "resource" = TG_ARGV[0] AND "id" = OLD."id";
	RETURN OLD;
END;
$$;
CREATE TRIGGER "tr_lab_paper_relations" AFTER DELETE ON "lab"."paper" FOR EACH ROW EXECUTE FUNCTION "lab"."delete_relations"('lab.paper');
CREATE TRIGGER "tr_lab_gpu_allocation_relations" AFTER DELETE ON "lab"."gpu_allocation" FOR EACH ROW EXECUTE FUNCTION "lab"."delete_relations"('lab.gpu_allocation');

-- `DATA-21`: row-level security on every visibility-bearing table, the second
-- check behind the pipeline's. Each policy reads the effective principal and
-- the bypass flag from the transaction-local settings the pipeline's
-- visibility session writes (`createPgVisibilitySession`), and permits a row
-- by an investigator relationship row (`AUTHZ-11`) on the record the
-- capability's visibility names. A run note is also its owner's
-- (`renderOwnerPolicy`'s clause): an own-account task reaches its own notes,
-- and a mandated run writes the note for the grantor who holds its paper.
-- Enabled and not forced: the migration owner owns the tables and is never a
-- unit's role. The relation table the policies read is no resource type.
-- The relation table's primary key leads with (resource, id), the columns each policy joins (`DATA-10`).
CREATE INDEX "ix_lab_run_note_owner" ON "lab"."run_note" ("owner_sub");
ALTER TABLE "lab"."paper" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "paper_related" ON "lab"."paper"
	USING (
		current_setting('app.visibility_bypass', true) = 'on'
		OR EXISTS (
			SELECT 1 FROM "lab"."relation" r
			 WHERE r."resource" = 'lab.paper' AND r."id" = "paper"."id" AND r."relation" = 'investigator'
			   AND r."subject_sub" = current_setting('app.effective_sub', true)
		)
	);
ALTER TABLE "lab"."gpu_allocation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "gpu_allocation_related" ON "lab"."gpu_allocation"
	USING (
		current_setting('app.visibility_bypass', true) = 'on'
		OR EXISTS (
			SELECT 1 FROM "lab"."relation" r
			 WHERE r."resource" = 'lab.gpu_allocation' AND r."id" = "gpu_allocation"."id" AND r."relation" = 'investigator'
			   AND r."subject_sub" = current_setting('app.effective_sub', true)
		)
	);
ALTER TABLE "lab"."deposit_request" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "deposit_request_related" ON "lab"."deposit_request"
	USING (
		current_setting('app.visibility_bypass', true) = 'on'
		OR EXISTS (
			SELECT 1 FROM "lab"."relation" r
			 WHERE r."resource" = 'lab.paper' AND r."id" = "deposit_request"."paper_id" AND r."relation" = 'investigator'
			   AND r."subject_sub" = current_setting('app.effective_sub', true)
		)
	);
ALTER TABLE "lab"."run_note" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "run_note_owner_or_related" ON "lab"."run_note"
	USING (
		current_setting('app.visibility_bypass', true) = 'on'
		OR "owner_sub" = current_setting('app.effective_sub', true)
		OR EXISTS (
			SELECT 1 FROM "lab"."relation" r
			 WHERE r."resource" = 'lab.paper' AND r."id" = "run_note"."paper_id" AND r."relation" = 'investigator'
			   AND r."subject_sub" = current_setting('app.effective_sub', true)
		)
	);
ALTER TABLE "lab"."staged_act" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "staged_act_party_or_related" ON "lab"."staged_act"
	USING (
		current_setting('app.visibility_bypass', true) = 'on'
		OR "recipient_sub" = current_setting('app.effective_sub', true)
		OR "requester_sub" = current_setting('app.effective_sub', true)
		OR EXISTS (
			SELECT 1 FROM "lab"."relation" r
			 WHERE r."resource" = 'lab.paper' AND r."id" = "staged_act"."paper_id" AND r."relation" = 'investigator'
			   AND r."subject_sub" = current_setting('app.effective_sub', true)
		)
	);
