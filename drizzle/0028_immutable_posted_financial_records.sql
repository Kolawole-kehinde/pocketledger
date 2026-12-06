-- Prevent updates/deletes on posted journal transactions and their entries/hold operations.
-- Posted financial records are immutable; corrections must be new records (reversals).

-- 1) Journal transactions: block any UPDATE/DELETE when posted (or generally block after posted)
CREATE OR REPLACE FUNCTION prevent_posted_journal_transaction_modification()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'POSTED' THEN
      RAISE EXCEPTION 'Cannot delete a posted journal transaction (%).', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Allow only transition from DRAFT->POSTED by setting status to POSTED and posted_at set,
    -- but our service does that in a controlled path. Still, to be safe, disallow changing
    -- core fields if it was already POSTED.
    IF OLD.status = 'POSTED' THEN
      RAISE EXCEPTION 'Cannot update a posted journal transaction (%).', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    -- If becoming POSTED, require posted_at to be set (basic sanity)
    IF NEW.status = 'POSTED' AND NEW.posted_at IS NULL THEN
      RAISE EXCEPTION 'Posted journal transaction must have posted_at set.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS journal_transactions_immutable_when_posted ON journal_transactions;
CREATE TRIGGER journal_transactions_immutable_when_posted
BEFORE UPDATE OR DELETE ON journal_transactions
FOR EACH ROW
EXECUTE FUNCTION prevent_posted_journal_transaction_modification();

-- 2) Ledger entries: immutable once created (no updates/deletes)
CREATE OR REPLACE FUNCTION prevent_ledger_entry_modification()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Ledger entries are immutable and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS ledger_entries_immutable ON ledger_entries;
CREATE TRIGGER ledger_entries_immutable
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW
EXECUTE FUNCTION prevent_ledger_entry_modification();

-- 3) Hold operations: immutable once created
CREATE OR REPLACE FUNCTION prevent_hold_operation_modification()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Hold operations are immutable and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS hold_operations_immutable ON hold_operations;
CREATE TRIGGER hold_operations_immutable
BEFORE UPDATE OR DELETE ON hold_operations
FOR EACH ROW
EXECUTE FUNCTION prevent_hold_operation_modification();

