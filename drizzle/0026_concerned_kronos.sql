-- Add an explicit terminal reason to financial holds and persist the hold
-- status produced by each operation so idempotent replays can return the
-- original outcome instead of the hold's later lifecycle state.
--
-- All new columns are added nullable, backfilled from existing data, and only
-- then made NOT NULL so the migration is safe on databases with rows.

CREATE TYPE "public"."financial_hold_terminal_reason" AS ENUM('SETTLED', 'RELEASED', 'EXPIRED');--> statement-breakpoint

ALTER TABLE "financial_holds" ADD COLUMN "terminal_reason" "financial_hold_terminal_reason";--> statement-breakpoint
ALTER TABLE "hold_operations" ADD COLUMN "resulting_status" "financial_hold_status";--> statement-breakpoint

-- Backfill terminal_reason and normalize legacy Design B mismatches.
UPDATE "financial_holds"
SET
  "status" = CASE
    WHEN "status" = 'RELEASED' AND "captured_amount" > 0
      AND ("amount" - "captured_amount" - "released_amount") = 0
    THEN 'SETTLED'::"financial_hold_status"
    ELSE "status"
  END,
  "terminal_reason" = CASE
    WHEN "status" = 'ACTIVE' THEN NULL
    WHEN "status" = 'SETTLED' THEN 'SETTLED'::"financial_hold_terminal_reason"
    WHEN "status" = 'EXPIRED' THEN 'EXPIRED'::"financial_hold_terminal_reason"
    WHEN "status" = 'RELEASED' AND "captured_amount" > 0
      AND ("amount" - "captured_amount" - "released_amount") = 0
    THEN 'SETTLED'::"financial_hold_terminal_reason"
    WHEN "status" = 'RELEASED' THEN 'RELEASED'::"financial_hold_terminal_reason"
    ELSE NULL
  END;--> statement-breakpoint

-- Backfill resulting_status per operation. EXPIRE always produces EXPIRED.
-- For each hold, replay operations in sequence_number order and derive the
-- hold status produced by that operation from cumulative amounts. This avoids
-- assuming all earlier operations left the hold ACTIVE and remains correct for
-- legacy holds with mixed capture/release histories.
WITH ordered_ops AS (
  SELECT
    o.id,
    o.hold_id,
    o.operation_type,
    o.amount,
    o.sequence_number,
    h.amount AS hold_amount
  FROM hold_operations o
  JOIN financial_holds h ON h.id = o.hold_id
),
running AS (
  SELECT
    id,
    hold_id,
    operation_type,
    sequence_number,
    hold_amount,
    SUM(CASE WHEN operation_type = 'CAPTURE' THEN amount ELSE 0 END)
      OVER (PARTITION BY hold_id ORDER BY sequence_number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS captured_so_far,
    SUM(CASE WHEN operation_type IN ('RELEASE', 'EXPIRE') THEN amount ELSE 0 END)
      OVER (PARTITION BY hold_id ORDER BY sequence_number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS released_so_far
  FROM ordered_ops
),
derived AS (
  SELECT
    id,
    CASE
      WHEN operation_type = 'EXPIRE' THEN 'EXPIRED'::"financial_hold_status"
      WHEN (hold_amount - captured_so_far - released_so_far) > 0 THEN 'ACTIVE'::"financial_hold_status"
      WHEN (hold_amount - captured_so_far - released_so_far) = 0 AND captured_so_far > 0 THEN 'SETTLED'::"financial_hold_status"
      WHEN (hold_amount - captured_so_far - released_so_far) = 0 AND captured_so_far = 0 AND released_so_far > 0 THEN 'RELEASED'::"financial_hold_status"
      ELSE 'ACTIVE'::"financial_hold_status"
    END AS resulting_status
  FROM running
)
UPDATE "hold_operations" AS o
SET "resulting_status" = d.resulting_status
FROM derived d
WHERE o.id = d.id;--> statement-breakpoint

ALTER TABLE "hold_operations" ALTER COLUMN "resulting_status" SET NOT NULL;--> statement-breakpoint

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
      );--> statement-breakpoint
