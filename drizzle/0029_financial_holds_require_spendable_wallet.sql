-- Enforce that any financial hold is placed against a CUSTOMER SPENDABLE_WALLET account.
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
$$;

DROP TRIGGER IF EXISTS financial_holds_account_purpose_check ON financial_holds;
CREATE TRIGGER financial_holds_account_purpose_check
BEFORE INSERT OR UPDATE OF ledger_account_id ON financial_holds
FOR EACH ROW
EXECUTE FUNCTION validate_financial_hold_account_purpose();

-- Reverse invariant: a ledger account referenced by any ACTIVE hold cannot be
-- changed to an incompatible owner type or account purpose. This closes the
-- bypass where financial_holds trigger alone would not fire on ledger_accounts.
CREATE OR REPLACE FUNCTION validate_ledger_account_hold_compatibility()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  active_hold_exists BOOLEAN;
BEGIN
  IF NEW.owner_type = 'CUSTOMER' AND NEW.account_purpose = 'SPENDABLE_WALLET' THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM financial_holds fh
    WHERE fh.ledger_account_id = NEW.id
  )
  INTO active_hold_exists;

  IF active_hold_exists THEN
    RAISE EXCEPTION 'Ledger account % cannot change to owner % / purpose % while financial holds exist.',
      NEW.id, NEW.owner_type, NEW.account_purpose
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ledger_accounts_hold_compatibility_check ON ledger_accounts;
CREATE TRIGGER ledger_accounts_hold_compatibility_check
BEFORE UPDATE OF owner_type, account_purpose ON ledger_accounts
FOR EACH ROW
EXECUTE FUNCTION validate_ledger_account_hold_compatibility();
