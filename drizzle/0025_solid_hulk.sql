-- Repair financial holds/hold operations schema while preserving existing data.
-- Notes:
-- 1) Drizzle migrations run in a transaction; PostgreSQL cannot use newly added enum
--    values in the same transaction. hold_operation_type is recreated instead of ADD VALUE.
-- 2) The financial_holds_expiry_idx partial index depends on the old
--    financial_hold_status enum and must be dropped before enum conversion.
-- 3) Legacy hold_operations rows (if any) receive deterministic compatibility values
--    for new actor/idempotency fields. These values preserve auditability but are not
--    genuine original request actor/idempotency metadata.

CREATE TYPE "public"."hold_actor_type" AS ENUM('USER', 'ADMIN', 'SYSTEM');--> statement-breakpoint

-- Remove constraints/indexes that depend on enums or will be recreated.
ALTER TABLE "financial_holds" DROP CONSTRAINT IF EXISTS "financial_holds_status_amount_consistency_check";--> statement-breakpoint
DROP INDEX IF EXISTS "financial_holds_expiry_idx";--> statement-breakpoint
ALTER TABLE "hold_operations" DROP CONSTRAINT IF EXISTS "hold_operations_amount_check";--> statement-breakpoint
ALTER TABLE "hold_operations" DROP CONSTRAINT IF EXISTS "hold_operations_journal_relationship_check";--> statement-breakpoint
ALTER TABLE "hold_operations" DROP CONSTRAINT IF EXISTS "hold_operations_performed_by_users_id_fk";--> statement-breakpoint

-- Convert financial_hold_status through text so old enum dependencies can be removed.
ALTER TABLE "financial_holds" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "financial_holds" ALTER COLUMN "status" SET DATA TYPE text USING "status"::text;--> statement-breakpoint

-- Defensively map legacy statuses to the new lifecycle. The current schema has no
-- legacy rows, but existing databases may contain pre-migration hold statuses.
UPDATE "financial_holds"
SET "status" = CASE
  WHEN "status" = 'PARTIALLY_SETTLED' THEN 'ACTIVE'
  WHEN "status" = 'CAPTURED' THEN 'SETTLED'
  WHEN "status" IN ('ACTIVE', 'SETTLED', 'RELEASED', 'EXPIRED') THEN "status"
  WHEN ("amount" - "captured_amount" - "released_amount") > 0 THEN 'ACTIVE'
  WHEN "captured_amount" = "amount" AND "released_amount" = 0 THEN 'SETTLED'
  WHEN "released_amount" > 0 AND ("amount" - "captured_amount" - "released_amount") = 0 THEN 'RELEASED'
  ELSE 'ACTIVE'
END;--> statement-breakpoint

DROP TYPE "public"."financial_hold_status";--> statement-breakpoint
CREATE TYPE "public"."financial_hold_status" AS ENUM('ACTIVE', 'SETTLED', 'RELEASED', 'EXPIRED');--> statement-breakpoint
ALTER TABLE "financial_holds"
  ALTER COLUMN "status" SET DATA TYPE "public"."financial_hold_status"
  USING "status"::"public"."financial_hold_status";--> statement-breakpoint
ALTER TABLE "financial_holds"
  ALTER COLUMN "status" SET DEFAULT 'ACTIVE'::"public"."financial_hold_status";--> statement-breakpoint

-- Recreate hold_operation_type to avoid ADD VALUE same-transaction restrictions.
ALTER TYPE "public"."hold_operation_type" RENAME TO "hold_operation_type_old";--> statement-breakpoint
CREATE TYPE "public"."hold_operation_type" AS ENUM('PLACE', 'CAPTURE', 'RELEASE', 'EXPIRE');--> statement-breakpoint
ALTER TABLE "hold_operations"
  ALTER COLUMN "operation_type" SET DATA TYPE "public"."hold_operation_type"
  USING "operation_type"::text::"public"."hold_operation_type";--> statement-breakpoint
DROP TYPE "public"."hold_operation_type_old";--> statement-breakpoint

-- Add new hold operation audit/idempotency columns as nullable, backfill legacy rows,
-- then enforce NOT NULL.
ALTER TABLE "hold_operations" ADD COLUMN "actor_type" "hold_actor_type";--> statement-breakpoint
ALTER TABLE "hold_operations" ADD COLUMN "actor_id" uuid;--> statement-breakpoint
ALTER TABLE "hold_operations" ADD COLUMN "idempotency_scope_id" uuid;--> statement-breakpoint
ALTER TABLE "hold_operations" ADD COLUMN "idempotency_key" varchar(255);--> statement-breakpoint
ALTER TABLE "hold_operations" ADD COLUMN "request_hash" varchar(64);--> statement-breakpoint

UPDATE "hold_operations"
SET
  "actor_type" = CASE
    WHEN "performed_by" IS NULL THEN 'SYSTEM'::"hold_actor_type"
    ELSE 'USER'::"hold_actor_type"
  END,
  "actor_id" = "performed_by",
  "idempotency_scope_id" = COALESCE("hold_id", "id"),
  "idempotency_key" = CASE
    WHEN "reference" IS NOT NULL AND length(trim("reference")) > 0 THEN 'legacy:' || "reference"
    ELSE 'legacy:operation:' || "id"::text
  END,
  "request_hash" = md5('legacy-hold-operation:' || "id"::text) || md5('legacy-hold-operation-hash:' || "id"::text)
WHERE
  "actor_type" IS NULL
  OR "idempotency_scope_id" IS NULL
  OR "idempotency_key" IS NULL
  OR "request_hash" IS NULL;--> statement-breakpoint

ALTER TABLE "hold_operations" ALTER COLUMN "actor_type" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "hold_operations" ALTER COLUMN "idempotency_scope_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "hold_operations" ALTER COLUMN "idempotency_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "hold_operations" ALTER COLUMN "request_hash" SET NOT NULL;--> statement-breakpoint

CREATE UNIQUE INDEX "hold_operations_capture_journal_unique" ON "hold_operations" USING btree ("journal_transaction_id") WHERE "hold_operations"."journal_transaction_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "financial_holds_expiry_idx" ON "financial_holds" USING btree ("expires_at") WHERE "financial_holds"."status" = 'ACTIVE';--> statement-breakpoint

ALTER TABLE "hold_operations" DROP COLUMN "performed_by";--> statement-breakpoint

ALTER TABLE "hold_operations" ADD CONSTRAINT "hold_operations_idempotency_unique" UNIQUE("idempotency_scope_id","operation_type","idempotency_key");--> statement-breakpoint

ALTER TABLE "financial_holds" ADD CONSTRAINT "financial_holds_status_amount_consistency_check" CHECK (
        (
          "financial_holds"."status" = 'ACTIVE'
          AND (
            "financial_holds"."amount" - "financial_holds"."captured_amount" -
            "financial_holds"."released_amount"
          ) > 0
        )
        OR
        (
          "financial_holds"."status" = 'SETTLED'
          AND "financial_holds"."captured_amount" = "financial_holds"."amount"
          AND "financial_holds"."released_amount" = 0
        )
        OR
        (
          "financial_holds"."status" = 'RELEASED'
          AND (
            "financial_holds"."amount" - "financial_holds"."captured_amount" -
            "financial_holds"."released_amount"
          ) = 0
          AND "financial_holds"."released_amount" > 0
        )
        OR
        (
          "financial_holds"."status" = 'EXPIRED'
          AND (
            "financial_holds"."amount" - "financial_holds"."captured_amount" -
            "financial_holds"."released_amount"
          ) = 0
          AND "financial_holds"."released_amount" > 0
        )
      );--> statement-breakpoint
ALTER TABLE "hold_operations" ADD CONSTRAINT "hold_operations_amount_check" CHECK ("hold_operations"."amount" > 0);--> statement-breakpoint
ALTER TABLE "hold_operations" ADD CONSTRAINT "hold_operations_actor_identity_check" CHECK (
        (
          "hold_operations"."actor_type" = 'SYSTEM'
          AND "hold_operations"."actor_id" IS NULL
        )
        OR
        (
          "hold_operations"."actor_type" IN ('USER', 'ADMIN')
          AND "hold_operations"."actor_id" IS NOT NULL
        )
      );--> statement-breakpoint
ALTER TABLE "hold_operations" ADD CONSTRAINT "hold_operations_idempotency_key_not_empty_check" CHECK (length(trim("hold_operations"."idempotency_key")) > 0);--> statement-breakpoint
ALTER TABLE "hold_operations" ADD CONSTRAINT "hold_operations_request_hash_format_check" CHECK ("hold_operations"."request_hash" ~ '^[a-fA-F0-9]{64}$');--> statement-breakpoint
ALTER TABLE "hold_operations" ADD CONSTRAINT "hold_operations_journal_relationship_check" CHECK (
        (
          "hold_operations"."operation_type" = 'CAPTURE'
          AND "hold_operations"."journal_transaction_id" IS NOT NULL
        )
        OR
        (
          "hold_operations"."operation_type" IN ('PLACE', 'RELEASE', 'EXPIRE')
          AND "hold_operations"."journal_transaction_id" IS NULL
        )
      );