-- Forward-only recovery/convergence migration.
-- Original applied SQL for 0026/0027/0029 is unrecoverable; this migration does
-- not reconstruct it. It safely converges both:
--  (A) existing DBs that already applied original 0026-0029 records
--  (B) fresh DBs that replay current worktree migration files + this migration
--
-- Safety: no financial amount/history deletion. Only deterministic resulting_status
-- and provable Design B terminal normalization updates. Ambiguity halts.

-- ---------------------------------------------------------------------------
-- 1) Financial-hold account-purpose validation and reverse compatibility protection
--    Hold insert/update takes FOR SHARE on ledger_accounts; account compatibility
--    update takes FOR UPDATE on ledger_accounts row and checks holds. This gives
--    compatible row-level locking in both race directions.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION validate_financial_hold_account_purpose()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  acct_owner_type TEXT;
  acct_purpose TEXT;
BEGIN
  SELECT la.owner_type::TEXT, la.account_purpose::TEXT
  INTO acct_owner_type, acct_purpose
  FROM ledger_accounts la
  WHERE la.id = NEW.ledger_account_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ledger account % does not exist for financial hold.', NEW.ledger_account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF acct_owner_type <> 'CUSTOMER' OR acct_purpose <> 'SPENDABLE_WALLET' THEN
    RAISE EXCEPTION 'Financial holds may only be placed on CUSTOMER SPENDABLE_WALLET accounts (account %, owner %, purpose %).',
      NEW.ledger_account_id, acct_owner_type, acct_purpose
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS financial_holds_account_purpose_check ON financial_holds;--> statement-breakpoint
CREATE TRIGGER financial_holds_account_purpose_check
BEFORE INSERT OR UPDATE OF ledger_account_id ON financial_holds
FOR EACH ROW
EXECUTE FUNCTION validate_financial_hold_account_purpose();--> statement-breakpoint
-- Reverse ledger-account compatibility protection
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION validate_ledger_account_hold_compatibility()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  hold_exists BOOLEAN;
BEGIN
  -- Only CUSTOMER + SPENDABLE_WALLET is compatible with financial holds.
  IF NEW.owner_type = 'CUSTOMER' AND NEW.account_purpose = 'SPENDABLE_WALLET' THEN
    RETURN NEW;
  END IF;

  -- The UPDATE statement has already acquired a row lock on ledger_accounts.
  -- financial_holds insert/update trigger takes FOR SHARE on the same account row,
  -- which conflicts with that row lock, so both race directions serialize.
  SELECT EXISTS (
    SELECT 1
    FROM financial_holds fh
    WHERE fh.ledger_account_id = NEW.id
  ) INTO hold_exists;

  IF hold_exists THEN
    RAISE EXCEPTION 'Ledger account % cannot change to owner % / purpose % while financial holds exist.',
      NEW.id, NEW.owner_type, NEW.account_purpose
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS ledger_accounts_hold_compatibility_check ON ledger_accounts;--> statement-breakpoint
CREATE TRIGGER ledger_accounts_hold_compatibility_check
BEFORE UPDATE OF owner_type, account_purpose ON ledger_accounts
FOR EACH ROW
EXECUTE FUNCTION validate_ledger_account_hold_compatibility();--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2) Deterministic hold operation replay validation + resulting_status correction
--    Rules: exactly one PLACE first matching hold amount; unique strictly ordered
--    sequence numbers (gaps allowed only as numbering gaps, not history ambiguity);
--    no operation after terminal; CAPTURE/RELEASE positive and <= remaining;
--    EXPIRE only when eligible by DB-time rules encoded in immutable history
--    (expires_at non-null and operation.created_at >= expires_at) and amount ==
--    remaining; CAPTURE has journal, PLACE/RELEASE/EXPIRE do not; replay totals
--    and final status/terminal reason must match hold. Ambiguity halts.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE IF NOT EXISTS _pl_hold_resulting_status_corrections (
  operation_id uuid PRIMARY KEY,
  expected_status financial_hold_status NOT NULL
) ON COMMIT DROP;
TRUNCATE _pl_hold_resulting_status_corrections;

DO $$
DECLARE
  h RECORD;
  op RECORD;
  prev_status financial_hold_status;
  prev_captured bigint;
  prev_released bigint;
  prev_remaining bigint;
  expected_status financial_hold_status;
  op_count integer;
  place_count integer;
  has_terminal boolean;
  seq_prev integer;
BEGIN
  FOR h IN
    SELECT id, ledger_account_id, amount, captured_amount, released_amount, status, terminal_reason, expires_at, created_at, currency
    FROM financial_holds
    ORDER BY id
    FOR UPDATE
  LOOP
    prev_status := NULL;
    prev_captured := 0;
    prev_released := 0;
    prev_remaining := h.amount;
    op_count := 0;
    place_count := 0;
    has_terminal := false;
    seq_prev := NULL;

    FOR op IN
      SELECT id, hold_id, operation_type, amount, sequence_number, resulting_status, journal_transaction_id, created_at
      FROM hold_operations
      WHERE hold_id = h.id
      ORDER BY sequence_number ASC, id ASC
    LOOP
      op_count := op_count + 1;

      IF seq_prev IS NOT NULL AND op.sequence_number <= seq_prev THEN
        RAISE EXCEPTION 'Ambiguous hold history: non-increasing sequence. hold_id=%, op_id=%, sequence_number=%, prev_sequence=%',
          h.id, op.id, op.sequence_number, seq_prev;
      END IF;
      seq_prev := op.sequence_number;

      IF has_terminal THEN
        RAISE EXCEPTION 'Ambiguous hold history: operation after terminal state. hold_id=%, op_id=%, sequence_number=%, operation_type=%',
          h.id, op.id, op.sequence_number, op.operation_type;
      END IF;

      IF op.amount <= 0 THEN
        RAISE EXCEPTION 'Ambiguous hold history: non-positive operation amount. hold_id=%, op_id=%, sequence_number=%',
          h.id, op.id, op.sequence_number;
      END IF;

      IF op.operation_type = 'PLACE' THEN
        place_count := place_count + 1;
        IF op_count <> 1 THEN
          RAISE EXCEPTION 'Ambiguous hold history: PLACE not first. hold_id=%, op_id=%, sequence_number=%',
            h.id, op.id, op.sequence_number;
        END IF;
        IF op.amount <> h.amount THEN
          RAISE EXCEPTION 'Ambiguous hold history: PLACE amount != hold amount. hold_id=%, op_id=%, op_amount=%, hold_amount=%',
            h.id, op.id, op.amount, h.amount;
        END IF;
        IF op.journal_transaction_id IS NOT NULL THEN
          RAISE EXCEPTION 'Ambiguous hold history: PLACE has journal. hold_id=%, op_id=%', h.id, op.id;
        END IF;
        expected_status := 'ACTIVE';
        prev_status := 'ACTIVE';
        prev_captured := 0;
        prev_released := 0;
        prev_remaining := h.amount;

      ELSIF op.operation_type = 'CAPTURE' THEN
        IF prev_status IS DISTINCT FROM 'ACTIVE' THEN
          RAISE EXCEPTION 'Ambiguous hold history: CAPTURE from non-ACTIVE state. hold_id=%, op_id=%, seq=%, prev_status=%',
            h.id, op.id, op.sequence_number, prev_status;
        END IF;
        IF op.amount > prev_remaining THEN
          RAISE EXCEPTION 'Ambiguous hold history: CAPTURE exceeds remaining. hold_id=%, op_id=%, seq=%, amount=%, remaining=%',
            h.id, op.id, op.sequence_number, op.amount, prev_remaining;
        END IF;
        IF op.journal_transaction_id IS NULL THEN
          RAISE EXCEPTION 'Ambiguous hold history: CAPTURE missing journal. hold_id=%, op_id=%', h.id, op.id;
        END IF;

        -- Validate the referenced journal proves the capture contract. A non-null
        -- journal id alone is insufficient: the row must exist, be POSTED, match
        -- hold currency/amount, identify this operation as a financial-hold
        -- capture, and contain exactly one balanced wallet DEBIT and one
        -- permitted SYSTEM destination CREDIT.
        PERFORM 1
        FROM journal_transactions jt
        WHERE jt.id = op.journal_transaction_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Ambiguous hold history: CAPTURE journal does not exist. hold_id=%, op_id=%, journal_id=%',
            h.id, op.id, op.journal_transaction_id;
        END IF;

        PERFORM 1
        FROM journal_transactions jt
        WHERE jt.id = op.journal_transaction_id
          AND jt.status = 'POSTED'
          AND jt.currency = h.currency
          AND jt.transaction_type = 'PAYMENT'
          AND jt.source_module = 'financial-hold'
          AND jt.source_reference = op.id::text
          AND jt.posting_purpose = 'FINANCIAL_HOLD_CAPTURE';
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Ambiguous hold history: CAPTURE journal does not match hold capture contract. hold_id=%, op_id=%, journal_id=%',
            h.id, op.id, op.journal_transaction_id;
        END IF;

        PERFORM 1
        FROM (
          SELECT
            COUNT(*) AS entry_count,
            COALESCE(SUM(CASE WHEN le.entry_type = 'DEBIT' THEN le.amount ELSE 0 END), 0) AS total_debits,
            COALESCE(SUM(CASE WHEN le.entry_type = 'CREDIT' THEN le.amount ELSE 0 END), 0) AS total_credits,
            COUNT(*) FILTER (
              WHERE le.entry_type = 'DEBIT'
                AND le.ledger_account_id = h.ledger_account_id
                AND le.currency = h.currency
                AND le.amount = op.amount
            ) AS wallet_debit_count,
            COUNT(*) FILTER (
              WHERE le.entry_type = 'CREDIT'
                AND le.ledger_account_id <> h.ledger_account_id
                AND le.currency = h.currency
                AND le.amount = op.amount
                AND la.owner_type = 'SYSTEM'
                AND la.currency = h.currency
                AND la.account_purpose IN ('SYSTEM_CLEARING', 'SYSTEM_REVENUE', 'SYSTEM_CASH')
                AND coa.normal_balance = 'CREDIT'
                AND la.system_account_definition_id IS NOT NULL
            ) AS destination_credit_count
          FROM ledger_entries le
          LEFT JOIN ledger_accounts la ON la.id = le.ledger_account_id
          LEFT JOIN chart_of_accounts coa ON coa.id = la.chart_account_id
          WHERE le.journal_transaction_id = op.journal_transaction_id
        ) s
        WHERE s.entry_count = 2
          AND s.wallet_debit_count = 1
          AND s.destination_credit_count = 1
          AND s.total_debits = op.amount
          AND s.total_credits = op.amount;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Ambiguous hold history: CAPTURE journal entries are not provably valid. hold_id=%, op_id=%, journal_id=%',
            h.id, op.id, op.journal_transaction_id;
        END IF;
        prev_captured := prev_captured + op.amount;
        prev_remaining := prev_remaining - op.amount;
        IF prev_remaining = 0 THEN
          expected_status := 'SETTLED';
          has_terminal := true;
        ELSE
          expected_status := 'ACTIVE';
        END IF;
        prev_status := expected_status;

      ELSIF op.operation_type = 'RELEASE' THEN
        IF prev_status IS DISTINCT FROM 'ACTIVE' THEN
          RAISE EXCEPTION 'Ambiguous hold history: RELEASE from non-ACTIVE state. hold_id=%, op_id=%, seq=%, prev_status=%',
            h.id, op.id, op.sequence_number, prev_status;
        END IF;
        IF op.amount > prev_remaining THEN
          RAISE EXCEPTION 'Ambiguous hold history: RELEASE exceeds remaining. hold_id=%, op_id=%, seq=%, amount=%, remaining=%',
            h.id, op.id, op.sequence_number, op.amount, prev_remaining;
        END IF;
        IF op.journal_transaction_id IS NOT NULL THEN
          RAISE EXCEPTION 'Ambiguous hold history: RELEASE has journal. hold_id=%, op_id=%', h.id, op.id;
        END IF;
        prev_released := prev_released + op.amount;
        prev_remaining := prev_remaining - op.amount;
        IF prev_remaining = 0 THEN
          IF prev_captured > 0 THEN
            expected_status := 'SETTLED';
          ELSE
            expected_status := 'RELEASED';
          END IF;
          has_terminal := true;
        ELSE
          expected_status := 'ACTIVE';
        END IF;
        prev_status := expected_status;

      ELSIF op.operation_type = 'EXPIRE' THEN
        IF prev_status IS DISTINCT FROM 'ACTIVE' THEN
          RAISE EXCEPTION 'Ambiguous hold history: EXPIRE from non-ACTIVE state. hold_id=%, op_id=%, seq=%, prev_status=%',
            h.id, op.id, op.sequence_number, prev_status;
        END IF;
        IF op.amount <> prev_remaining THEN
          RAISE EXCEPTION 'Ambiguous hold history: EXPIRE amount must equal remaining. hold_id=%, op_id=%, seq=%, amount=%, remaining=%',
            h.id, op.id, op.sequence_number, op.amount, prev_remaining;
        END IF;
        IF h.expires_at IS NULL THEN
          RAISE EXCEPTION 'Ambiguous hold history: EXPIRE on hold without expires_at. hold_id=%, op_id=%, seq=%',
            h.id, op.id, op.sequence_number;
        END IF;
        IF op.created_at < h.expires_at THEN
          RAISE EXCEPTION 'Ambiguous hold history: EXPIRE not eligible by expiry timestamp. hold_id=%, op_id=%, seq=%, expires_at=%, op_created_at=%',
            h.id, op.id, op.sequence_number, h.expires_at, op.created_at;
        END IF;
        IF op.journal_transaction_id IS NOT NULL THEN
          RAISE EXCEPTION 'Ambiguous hold history: EXPIRE has journal. hold_id=%, op_id=%', h.id, op.id;
        END IF;
        prev_released := prev_released + op.amount;
        prev_remaining := 0;
        IF prev_captured > 0 THEN
          expected_status := 'SETTLED';
        ELSE
          expected_status := 'EXPIRED';
        END IF;
        has_terminal := true;
        prev_status := expected_status;

      ELSE
        RAISE EXCEPTION 'Ambiguous hold history: unknown operation type. hold_id=%, op_id=%, type=%',
          h.id, op.id, op.operation_type;
      END IF;

      IF prev_captured < 0 OR prev_released < 0 OR prev_remaining < 0 OR prev_captured + prev_released > h.amount THEN
        RAISE EXCEPTION 'Ambiguous hold history: amount invariant violated. hold_id=%, op_id=%, seq=%',
          h.id, op.id, op.sequence_number;
      END IF;

      IF op.resulting_status IS DISTINCT FROM expected_status THEN
        -- Record provably wrong resulting_status for controlled correction after validation.
        -- Financial amounts/history rows are preserved.
        INSERT INTO _pl_hold_resulting_status_corrections(operation_id, expected_status)
        VALUES (op.id, expected_status)
        ON CONFLICT (operation_id) DO UPDATE SET expected_status = EXCLUDED.expected_status;
      END IF;
    END LOOP;

    IF op_count = 0 THEN
      RAISE EXCEPTION 'Ambiguous hold history: no operations. hold_id=%', h.id;
    END IF;
    IF place_count <> 1 THEN
      RAISE EXCEPTION 'Ambiguous hold history: expected exactly one PLACE. hold_id=%, place_count=%', h.id, place_count;
    END IF;

    IF prev_captured IS DISTINCT FROM h.captured_amount
      OR prev_released IS DISTINCT FROM h.released_amount
      OR prev_remaining IS DISTINCT FROM (h.amount - h.captured_amount - h.released_amount) THEN
      RAISE EXCEPTION 'Ambiguous hold history: replay aggregates differ from hold. hold_id=%, replay_captured=%, replay_released=%, replay_remaining=%, hold_captured=%, hold_released=%, hold_remaining=%',
        h.id, prev_captured, prev_released, prev_remaining, h.captured_amount, h.released_amount, (h.amount - h.captured_amount - h.released_amount);
    END IF;

    IF prev_status IS DISTINCT FROM h.status THEN
      -- Provably safe Design B normalization: a RELEASED or EXPIRED hold with
      -- captured amount and zero remaining is deterministically SETTLED.
      -- Normalize it here so replay validation can continue; ambiguous cases
      -- still halt.
      IF (h.status = 'RELEASED' OR h.status = 'EXPIRED')
        AND prev_status = 'SETTLED'
        AND h.captured_amount > 0
        AND (h.amount - h.captured_amount - h.released_amount) = 0 THEN
        UPDATE financial_holds
        SET status = 'SETTLED'::financial_hold_status,
            terminal_reason = 'SETTLED'::financial_hold_terminal_reason
        WHERE id = h.id;
        -- keep local view consistent for subsequent checks
        h.status := 'SETTLED';
        h.terminal_reason := 'SETTLED';
      ELSE
        RAISE EXCEPTION 'Ambiguous hold history: replay final status differs from hold. hold_id=%, replay_status=%, hold_status=%',
          h.id, prev_status, h.status;
      END IF;
    END IF;

    -- Provable legacy mixed-terminal normalization (Design B): only when replay
    -- proves SETTLED outcome and amounts are fully consistent.
    IF h.terminal_reason::text = 'MIXED_CAPTURE_RELEASE' THEN
      IF prev_status = 'SETTLED'
        AND h.captured_amount > 0
        AND (h.amount - h.captured_amount - h.released_amount) = 0
        AND (h.status = 'SETTLED' OR h.status = 'RELEASED') THEN
        UPDATE financial_holds
        SET status = 'SETTLED'::financial_hold_status,
            terminal_reason = 'SETTLED'::financial_hold_terminal_reason
        WHERE id = h.id;
        h.status := 'SETTLED';
        h.terminal_reason := 'SETTLED';
      ELSE
        RAISE EXCEPTION 'Ambiguous MIXED_CAPTURE_RELEASE hold cannot be safely normalized. hold_id=%, status=%, terminal_reason=%, replay_status=%, amount=%, captured=%, released=%',
          h.id, h.status, h.terminal_reason, prev_status, h.amount, h.captured_amount, h.released_amount;
      END IF;
    END IF;

    IF h.status = 'ACTIVE' AND h.terminal_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Ambiguous hold history: ACTIVE hold has terminal_reason. hold_id=%, terminal_reason=%', h.id, h.terminal_reason;
    ELSIF h.status = 'SETTLED' AND h.terminal_reason IS DISTINCT FROM 'SETTLED' THEN
      RAISE EXCEPTION 'Ambiguous hold history: SETTLED hold terminal_reason mismatch. hold_id=%, terminal_reason=%', h.id, h.terminal_reason;
    ELSIF h.status = 'RELEASED' AND h.terminal_reason IS DISTINCT FROM 'RELEASED' THEN
      RAISE EXCEPTION 'Ambiguous hold history: RELEASED hold terminal_reason mismatch. hold_id=%, terminal_reason=%', h.id, h.terminal_reason;
    ELSIF h.status = 'EXPIRED' AND h.terminal_reason IS DISTINCT FROM 'EXPIRED' THEN
      RAISE EXCEPTION 'Ambiguous hold history: EXPIRED hold terminal_reason mismatch. hold_id=%, terminal_reason=%', h.id, h.terminal_reason;
    END IF;

    IF NOT (
      (h.status='ACTIVE' AND h.terminal_reason IS NULL AND (h.amount-h.captured_amount-h.released_amount)>0)
      OR (h.status='SETTLED' AND h.terminal_reason='SETTLED' AND (h.amount-h.captured_amount-h.released_amount)=0 AND h.captured_amount>0)
      OR (h.status='RELEASED' AND h.terminal_reason='RELEASED' AND (h.amount-h.captured_amount-h.released_amount)=0 AND h.captured_amount=0 AND h.released_amount>0)
      OR (h.status='EXPIRED' AND h.terminal_reason='EXPIRED' AND (h.amount-h.captured_amount-h.released_amount)=0 AND h.captured_amount=0 AND h.released_amount>0)
    ) THEN
      RAISE EXCEPTION 'Ambiguous hold history: hold fails Design B invariant. hold_id=%, status=%, terminal_reason=%, amount=%, captured=%, released=%',
        h.id, h.status, h.terminal_reason, h.amount, h.captured_amount, h.released_amount;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint

-- Apply only deterministic resulting_status corrections proven above.
DO $$
DECLARE
  trig_disabled boolean := false;
  trig_enabled boolean := false;
BEGIN
  IF EXISTS (SELECT 1 FROM _pl_hold_resulting_status_corrections) THEN
    ALTER TABLE public.hold_operations DISABLE TRIGGER hold_operations_immutable;
    trig_disabled := true;
    UPDATE public.hold_operations o
    SET resulting_status = c.expected_status
    FROM _pl_hold_resulting_status_corrections c
    WHERE o.id = c.operation_id
      AND o.resulting_status IS DISTINCT FROM c.expected_status;
    ALTER TABLE public.hold_operations ENABLE TRIGGER hold_operations_immutable;
    SELECT (t.tgenabled = 'O') INTO trig_enabled
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'hold_operations'
      AND t.tgname = 'hold_operations_immutable' AND NOT t.tgisinternal;
    IF NOT COALESCE(trig_enabled, false) THEN
      RAISE EXCEPTION 'Safety failure: hold_operations_immutable trigger not restored after resulting_status correction.';
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  IF trig_disabled THEN
    BEGIN
      ALTER TABLE public.hold_operations ENABLE TRIGGER hold_operations_immutable;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  RAISE;
END $$;--> statement-breakpoint

DO $$
DECLARE
  has_mixed_label BOOLEAN;
  bad RECORD;
  enum_oid oid;
  enum_schema text;
  enum_name text;
BEGIN
  -- Resolve the actual enum used by public.financial_holds.terminal_reason.
  -- Do not rely on typname alone; verify schema/type relationship.
  SELECT t.oid, n.nspname, t.typname
  INTO enum_oid, enum_schema, enum_name
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace cn ON cn.oid = c.relnamespace
  JOIN pg_type t ON t.oid = a.atttypid
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE cn.nspname = 'public'
    AND c.relname = 'financial_holds'
    AND a.attname = 'terminal_reason'
    AND a.attnum > 0
    AND NOT a.attisdropped;

  IF enum_oid IS NULL THEN
    RAISE EXCEPTION 'Safety failure: could not resolve enum type for public.financial_holds.terminal_reason';
  END IF;
  IF enum_schema <> 'public' THEN
    RAISE EXCEPTION 'Safety failure: public.financial_holds.terminal_reason uses unexpected enum schema %.%', enum_schema, enum_name;
  END IF;
  IF enum_name <> 'financial_hold_terminal_reason' THEN
    RAISE EXCEPTION 'Safety failure: public.financial_holds.terminal_reason uses unexpected enum type %.%', enum_schema, enum_name;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_enum e
    WHERE e.enumtypid = enum_oid
      AND e.enumlabel = 'MIXED_CAPTURE_RELEASE'
  ) INTO has_mixed_label;

  IF has_mixed_label THEN
    -- ensure enum conversion targets public schema only
    FOR bad IN
      SELECT id, status, terminal_reason::text AS tr, amount, captured_amount, released_amount
      FROM financial_holds
      WHERE terminal_reason::text = 'MIXED_CAPTURE_RELEASE'
        AND NOT (
          captured_amount > 0
          AND (amount - captured_amount - released_amount) = 0
        )
      LIMIT 20
    LOOP
      RAISE EXCEPTION 'Ambiguous MIXED_CAPTURE_RELEASE hold cannot be safely normalized. hold_id=%, status=%, terminal_reason=%, amount=%, captured=%, released=%',
        bad.id, bad.status, bad.tr, bad.amount, bad.captured_amount, bad.released_amount;
    END LOOP;

    UPDATE financial_holds
    SET status = 'SETTLED'::financial_hold_status,
        terminal_reason = 'SETTLED'::financial_hold_terminal_reason
    WHERE terminal_reason::text = 'MIXED_CAPTURE_RELEASE'
      AND captured_amount > 0
      AND (amount - captured_amount - released_amount) = 0;

    -- Dependency-aware enum conversion: create replacement type, switch column,
    -- then drop old type only when no dependencies remain.
    ALTER TABLE financial_holds DROP CONSTRAINT IF EXISTS financial_holds_status_amount_consistency_check;
    ALTER TABLE financial_holds DROP CONSTRAINT IF EXISTS financial_holds_terminal_reason_consistency_check;

    IF EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE t.typname = 'financial_hold_terminal_reason_new' AND n.nspname='public') THEN
      DROP TYPE public.financial_hold_terminal_reason_new;
    END IF;
    CREATE TYPE public.financial_hold_terminal_reason_new AS ENUM ('SETTLED', 'RELEASED', 'EXPIRED');
    ALTER TABLE public.financial_holds
      ALTER COLUMN terminal_reason TYPE public.financial_hold_terminal_reason_new
      USING terminal_reason::text::public.financial_hold_terminal_reason_new;

    -- Dependency-aware conversion: refuse to drop the old enum when any
    -- unsupported dependency remains (columns, domains, functions, views,
    -- defaults, constraints, etc.). Never DROP TYPE ... CASCADE.
    FOR bad IN
      SELECT
        d.classid::regclass::text AS dependent_catalog,
        pg_describe_object(d.classid, d.objid, d.objsubid) AS dependent_object,
        d.deptype
      FROM pg_depend d
      WHERE d.refobjid = enum_oid
        AND d.deptype <> 'i'
        AND NOT (
          d.classid = 'pg_type'::regclass
          AND d.objid = (SELECT oid FROM pg_type WHERE typname = 'financial_hold_terminal_reason_new' AND typnamespace = 'public'::regnamespace LIMIT 1)
        )
        AND NOT (
          d.classid = 'pg_class'::regclass
          AND d.objid = 'public.financial_holds'::regclass
          AND d.objsubid = (
            SELECT attnum FROM pg_attribute
            WHERE attrelid = 'public.financial_holds'::regclass
              AND attname = 'terminal_reason' AND NOT attisdropped
          )
        )
    LOOP
      RAISE EXCEPTION 'Cannot safely convert %.%: dependent object remains (% deptype=%): %',
        enum_schema, enum_name, bad.dependent_catalog, bad.deptype, bad.dependent_object;
    END LOOP;

    -- Also block unexpected column/type dependencies discovered via attribute
    -- catalog (covers cases not surfaced as the same pg_depend shape).
    FOR bad IN
      SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type_name
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE a.atttypid = enum_oid
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND NOT (n.nspname = 'public' AND c.relname = 'financial_holds' AND a.attname = 'terminal_reason')
    LOOP
      RAISE EXCEPTION 'Cannot safely convert %.%: dependent column remains: %.%.% (%)',
        enum_schema, enum_name, bad.nspname, bad.relname, bad.attname, bad.type_name;
    END LOOP;

    -- Safe only because dependency checks above proved no remaining references.
    DROP TYPE public.financial_hold_terminal_reason;
    ALTER TYPE public.financial_hold_terminal_reason_new RENAME TO financial_hold_terminal_reason;
  END IF;

  FOR bad IN
    SELECT id, status, terminal_reason, amount, captured_amount, released_amount
    FROM financial_holds
    WHERE status = 'RELEASED' AND captured_amount > 0
      AND (amount - captured_amount - released_amount) <> 0
    LIMIT 20
  LOOP
    RAISE EXCEPTION 'Ambiguous RELEASED hold with captured amount and nonzero remaining. hold_id=%, status=%, terminal_reason=%, amount=%, captured=%, released=%',
      bad.id, bad.status, bad.terminal_reason, bad.amount, bad.captured_amount, bad.released_amount;
  END LOOP;

  UPDATE financial_holds
  SET status = 'SETTLED'::financial_hold_status,
      terminal_reason = 'SETTLED'::financial_hold_terminal_reason
  WHERE status = 'RELEASED'
    AND captured_amount > 0
    AND (amount - captured_amount - released_amount) = 0;
END $$;--> statement-breakpoint

ALTER TABLE financial_holds DROP CONSTRAINT IF EXISTS financial_holds_status_amount_consistency_check;--> statement-breakpoint
ALTER TABLE financial_holds ADD CONSTRAINT financial_holds_status_amount_consistency_check CHECK (
  (status = 'ACTIVE'::financial_hold_status AND (amount - captured_amount - released_amount) > 0)
  OR (status = 'SETTLED'::financial_hold_status AND (amount - captured_amount - released_amount) = 0 AND captured_amount > 0)
  OR (status = 'RELEASED'::financial_hold_status AND (amount - captured_amount - released_amount) = 0 AND captured_amount = 0 AND released_amount > 0)
  OR (status = 'EXPIRED'::financial_hold_status AND (amount - captured_amount - released_amount) = 0 AND captured_amount = 0 AND released_amount > 0)
);--> statement-breakpoint

ALTER TABLE financial_holds DROP CONSTRAINT IF EXISTS financial_holds_terminal_reason_consistency_check;--> statement-breakpoint
ALTER TABLE financial_holds ADD CONSTRAINT financial_holds_terminal_reason_consistency_check CHECK (
  (status = 'ACTIVE'::financial_hold_status AND terminal_reason IS NULL)
  OR (status = 'SETTLED'::financial_hold_status AND terminal_reason = 'SETTLED'::financial_hold_terminal_reason)
  OR (status = 'RELEASED'::financial_hold_status AND terminal_reason = 'RELEASED'::financial_hold_terminal_reason)
  OR (status = 'EXPIRED'::financial_hold_status AND terminal_reason = 'EXPIRED'::financial_hold_terminal_reason)
);
