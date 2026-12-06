-- Design B: a hold completed with any captured amount is SETTLED, even if it
-- also had releases. RELEASED is reserved for holds with zero captured amount.
-- MIXED_CAPTURE_RELEASE is removed from the terminal reason enum.
--
-- This migration is safe for databases that may contain legacy
-- MIXED_CAPTURE_RELEASE rows: it remaps them to SETTLED before recreating the
-- enum type.

ALTER TABLE "financial_holds" DROP CONSTRAINT "financial_holds_status_amount_consistency_check";--> statement-breakpoint
ALTER TABLE "financial_holds" DROP CONSTRAINT "financial_holds_terminal_reason_consistency_check";--> statement-breakpoint

-- Remap legacy mixed terminal rows to Design B semantics before enum recreation.
UPDATE "financial_holds"
SET
  "status" = 'SETTLED'::"financial_hold_status",
  "terminal_reason" = 'SETTLED'
WHERE "terminal_reason"::text = 'MIXED_CAPTURE_RELEASE';--> statement-breakpoint

-- Any RELEASED row that still has captured amount is inconsistent with Design B
-- and must become SETTLED.
UPDATE "financial_holds"
SET
  "status" = 'SETTLED'::"financial_hold_status",
  "terminal_reason" = 'SETTLED'
WHERE "status" = 'RELEASED'
  AND "captured_amount" > 0
  AND ("amount" - "captured_amount" - "released_amount") = 0;--> statement-breakpoint

ALTER TABLE "financial_holds" ALTER COLUMN "terminal_reason" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."financial_hold_terminal_reason";--> statement-breakpoint
CREATE TYPE "public"."financial_hold_terminal_reason" AS ENUM('SETTLED', 'RELEASED', 'EXPIRED');--> statement-breakpoint
ALTER TABLE "financial_holds" ALTER COLUMN "terminal_reason" SET DATA TYPE "public"."financial_hold_terminal_reason" USING "terminal_reason"::"public"."financial_hold_terminal_reason";--> statement-breakpoint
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
          AND (
            "financial_holds"."amount" - "financial_holds"."captured_amount" - "financial_holds"."released_amount"
          ) = 0
          AND "financial_holds"."captured_amount" > 0
        )
        OR
        (
          "financial_holds"."status" = 'RELEASED'
          AND (
            "financial_holds"."amount" - "financial_holds"."captured_amount" - "financial_holds"."released_amount"
          ) = 0
          AND "financial_holds"."captured_amount" = 0
          AND "financial_holds"."released_amount" > 0
        )
        OR
        (
          "financial_holds"."status" = 'EXPIRED'
          AND (
            "financial_holds"."amount" - "financial_holds"."captured_amount" - "financial_holds"."released_amount"
          ) = 0
          AND "financial_holds"."released_amount" >= 0
        )
      );--> statement-breakpoint
ALTER TABLE "financial_holds" ADD CONSTRAINT "financial_holds_terminal_reason_consistency_check" CHECK (
        (
          "financial_holds"."status" = 'ACTIVE'
          AND "financial_holds"."terminal_reason" IS NULL
        )
        OR
        (
          "financial_holds"."status" = 'SETTLED'
          AND "financial_holds"."terminal_reason" = 'SETTLED'
        )
        OR
        (
          "financial_holds"."status" = 'RELEASED'
          AND "financial_holds"."terminal_reason" = 'RELEASED'
        )
        OR
        (
          "financial_holds"."status" = 'EXPIRED'
          AND "financial_holds"."terminal_reason" = 'EXPIRED'
        )
      );
