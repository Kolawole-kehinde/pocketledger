import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DATABASE } from '../../../infrastructure/database/database.provider.js';
import type { Database, DatabaseExecutor } from '../../../infrastructure/database/database.types.js';

export interface FinancialHoldDiscrepancy {
  type: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  subjectType: string;
  subjectId: string;
  details: Record<string, unknown>;
}

@Injectable()
export class FinancialHoldReconciliationService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async reconcile(limit = 100): Promise<{
    checkedAt: string;
    discrepancies: FinancialHoldDiscrepancy[];
  }> {
    const normalizedLimit = this.normalizeLimit(limit);
    const discrepancies: FinancialHoldDiscrepancy[] = [];
    // Use a single read-only REPEATABLE READ snapshot so all independent
    // checks observe the same committed state. Without this, concurrent
    // hold/ledger commits can make separately-executed checks disagree.
    return await this.db.transaction(
      async (tx) => {
        const checkedAtRows = await tx.execute(
          sql`SELECT transaction_timestamp() AS checked_at`,
        );
        const checkedAtRaw = (checkedAtRows.rows[0] as { checked_at?: Date | string } | undefined)?.checked_at;
        const checkedAt =
          checkedAtRaw instanceof Date
            ? checkedAtRaw.toISOString()
            : new Date(checkedAtRaw ?? Date.now()).toISOString();

        const checks = await Promise.all([
          this.findUnbalancedJournals(tx, normalizedLimit),
          this.findProjectionMismatches(tx, normalizedLimit),
          this.findHeldAmountMismatches(tx, normalizedLimit),
          this.findHoldAggregateMismatches(tx, normalizedLimit),
          this.findCaptureJournalMismatches(tx, normalizedLimit),
          this.findTerminalStatusMismatches(tx, normalizedLimit),
          this.findExpiredActiveHolds(tx, normalizedLimit),
          this.findCurrencyAccountMismatches(tx, normalizedLimit),
          this.findOperationSequenceMismatches(tx, normalizedLimit),
        ]);
        for (const group of checks) discrepancies.push(...group);
        return { checkedAt, discrepancies };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  private normalizeLimit(limit: number): number {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error('reconciliation limit must be a positive integer');
    }
    return Math.min(limit, 1000);
  }

  private async findUnbalancedJournals(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      SELECT jt.id, jt.currency,
             COALESCE(SUM(CASE WHEN le.entry_type = 'DEBIT' THEN le.amount ELSE 0 END),0) AS debits,
             COALESCE(SUM(CASE WHEN le.entry_type = 'CREDIT' THEN le.amount ELSE 0 END),0) AS credits
      FROM journal_transactions jt
      LEFT JOIN ledger_entries le ON le.journal_transaction_id = jt.id
      WHERE jt.status = 'POSTED'
      GROUP BY jt.id, jt.currency
      HAVING COALESCE(SUM(CASE WHEN le.entry_type = 'DEBIT' THEN le.amount ELSE 0 END),0)
          <> COALESCE(SUM(CASE WHEN le.entry_type = 'CREDIT' THEN le.amount ELSE 0 END),0)
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'UNBALANCED_JOURNAL',
      severity: 'CRITICAL' as const,
      subjectType: 'JOURNAL_TRANSACTION',
      subjectId: String(r.id),
      details: {
        journal_transaction_id: String(r.id),
        currency: r.currency,
        expected_total: r.credits,
        actual_total: r.debits,
        total_debits: r.debits,
        total_credits: r.credits,
      } as Record<string, unknown>,
    }));
  }

  private async findProjectionMismatches(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      WITH entry_totals AS (
        SELECT le.ledger_account_id,
               COALESCE(SUM(CASE WHEN le.entry_type='DEBIT' THEN le.amount ELSE 0 END),0) AS debits,
               COALESCE(SUM(CASE WHEN le.entry_type='CREDIT' THEN le.amount ELSE 0 END),0) AS credits
        FROM ledger_entries le
        JOIN journal_transactions jt ON jt.id = le.journal_transaction_id
        WHERE jt.status = 'POSTED'
        GROUP BY le.ledger_account_id
      ),
      expected AS (
        SELECT et.ledger_account_id, et.debits, et.credits,
               CASE WHEN coa.normal_balance='DEBIT' THEN et.debits-et.credits ELSE et.credits-et.debits END AS posted_balance
        FROM entry_totals et
        JOIN ledger_accounts la ON la.id = et.ledger_account_id
        JOIN chart_of_accounts coa ON coa.id = la.chart_account_id
      ),
      accounts_with_posted_entries AS (
        SELECT DISTINCT e.ledger_account_id FROM expected e
      ),
      unioned AS (
        -- Accounts with posted entries but missing or mismatched projection rows.
        SELECT
          e.ledger_account_id,
          e.debits AS expected_total_debits,
          e.credits AS expected_total_credits,
          e.posted_balance AS expected_posted_balance,
          lab.total_debits AS actual_total_debits,
          lab.total_credits AS actual_total_credits,
          lab.posted_balance AS actual_posted_balance,
          (lab.ledger_account_id IS NULL) AS projection_missing
        FROM expected e
        LEFT JOIN ledger_account_balances lab ON lab.ledger_account_id = e.ledger_account_id
        WHERE lab.ledger_account_id IS NULL
           OR lab.total_debits <> e.debits
           OR lab.total_credits <> e.credits
           OR lab.posted_balance <> e.posted_balance

        UNION ALL

        -- Projection rows that exist but have no posted ledger entries.
        -- A missing projection for a ledger account with no posted entries is
        -- also reported (the account exists but has no projection row).
        SELECT
          la.id AS ledger_account_id,
          0::bigint AS expected_total_debits,
          0::bigint AS expected_total_credits,
          0::bigint AS expected_posted_balance,
          lab.total_debits AS actual_total_debits,
          lab.total_credits AS actual_total_credits,
          lab.posted_balance AS actual_posted_balance,
          (lab.ledger_account_id IS NULL) AS projection_missing
        FROM ledger_accounts la
        LEFT JOIN ledger_account_balances lab ON lab.ledger_account_id = la.id
        LEFT JOIN accounts_with_posted_entries ape ON ape.ledger_account_id = la.id
        WHERE ape.ledger_account_id IS NULL
          AND (
            lab.ledger_account_id IS NULL
            OR COALESCE(lab.total_debits, 0) <> 0
            OR COALESCE(lab.total_credits, 0) <> 0
            OR COALESCE(lab.posted_balance, 0) <> 0
          )
      )
      SELECT * FROM unioned
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'PROJECTION_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'LEDGER_ACCOUNT',
      subjectId: String(r.ledger_account_id),
      details: {
        ledger_account_id: String(r.ledger_account_id),
        projection_missing: r.projection_missing === true,
        expected_total_debits: r.expected_total_debits,
        actual_total_debits: r.actual_total_debits,
        expected_total_credits: r.expected_total_credits,
        actual_total_credits: r.actual_total_credits,
        expected_posted_balance: r.expected_posted_balance,
        actual_posted_balance: r.actual_posted_balance,
      } as Record<string, unknown>,
    }));
  }

  private async findHeldAmountMismatches(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      WITH expected AS (
        SELECT ledger_account_id,
               COALESCE(SUM(amount - captured_amount - released_amount),0) AS expected_held
        FROM financial_holds
        WHERE status = 'ACTIVE'
        GROUP BY ledger_account_id
      )
      SELECT COALESCE(e.ledger_account_id, lab.ledger_account_id) AS ledger_account_id,
             COALESCE(e.expected_held,0) AS expected_held,
             COALESCE(lab.held_amount,0) AS actual_held
      FROM expected e
      FULL OUTER JOIN ledger_account_balances lab ON lab.ledger_account_id = e.ledger_account_id
      WHERE COALESCE(e.expected_held,0) <> COALESCE(lab.held_amount,0)
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'HELD_AMOUNT_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'LEDGER_ACCOUNT',
      subjectId: String(r.ledger_account_id),
      details: {
        ledger_account_id: String(r.ledger_account_id),
        expected_held_amount: r.expected_held,
        actual_held_amount: r.actual_held,
      } as Record<string, unknown>,
    }));
  }

  private async findHoldAggregateMismatches(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      WITH op_totals AS (
        SELECT hold_id,
               COALESCE(SUM(CASE WHEN operation_type='CAPTURE' THEN amount ELSE 0 END),0) AS captured,
               COALESCE(SUM(CASE WHEN operation_type IN ('RELEASE','EXPIRE') THEN amount ELSE 0 END),0) AS released
        FROM hold_operations
        GROUP BY hold_id
      )
      SELECT fh.id, fh.captured_amount, fh.released_amount, fh.amount,
             COALESCE(ot.captured,0) AS op_captured, COALESCE(ot.released,0) AS op_released,
             (fh.amount - fh.captured_amount - fh.released_amount) AS remaining_amount
      FROM financial_holds fh
      LEFT JOIN op_totals ot ON ot.hold_id = fh.id
      WHERE fh.captured_amount <> COALESCE(ot.captured,0)
         OR fh.released_amount <> COALESCE(ot.released,0)
         OR fh.captured_amount + fh.released_amount > fh.amount
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'HOLD_AGGREGATE_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'FINANCIAL_HOLD',
      subjectId: String(r.id),
      details: {
        hold_id: String(r.id),
        hold_amount: r.amount,
        expected_captured_amount: r.op_captured,
        actual_captured_amount: r.captured_amount,
        expected_released_amount: r.op_released,
        actual_released_amount: r.released_amount,
        remaining_amount: r.remaining_amount,
      } as Record<string, unknown>,
    }));
  }

  private async findCaptureJournalMismatches(tx: DatabaseExecutor, limit: number) {
    // A capture must be backed by exactly one POSTED journal in the hold
    // currency, with exactly two balanced entries: a DEBIT of the operation
    // amount on the customer wallet and a CREDIT of the same amount on a
    // different SYSTEM-owned destination account, with capture contract metadata.
    const rows = await tx.execute(sql`
      WITH captures AS (
        SELECT ho.id AS operation_id, ho.hold_id, ho.journal_transaction_id,
               ho.amount AS operation_amount, ho.currency AS operation_currency,
               fh.ledger_account_id AS wallet_account_id,
               jt.id AS journal_id, jt.status AS journal_status,
               jt.currency AS journal_currency,
               jt.transaction_type AS journal_transaction_type,
               jt.source_module AS journal_source_module,
               jt.source_reference AS journal_source_reference,
               jt.posting_purpose AS journal_posting_purpose
        FROM hold_operations ho
        JOIN financial_holds fh ON fh.id = ho.hold_id
        LEFT JOIN journal_transactions jt ON jt.id = ho.journal_transaction_id
        WHERE ho.operation_type = 'CAPTURE'
      ),
      rolled AS (
        SELECT
          c.operation_id, c.hold_id, c.journal_transaction_id, c.operation_amount,
          c.operation_currency, c.wallet_account_id, c.journal_id,
          c.journal_status, c.journal_currency,
          c.journal_transaction_type, c.journal_source_module,
          c.journal_source_reference, c.journal_posting_purpose,
          COUNT(le.id) AS entry_count,
          COALESCE(SUM(CASE WHEN le.entry_type = 'DEBIT' THEN le.amount ELSE 0 END), 0) AS total_debits,
          COALESCE(SUM(CASE WHEN le.entry_type = 'CREDIT' THEN le.amount ELSE 0 END), 0) AS total_credits,
          COUNT(*) FILTER (
            WHERE le.entry_type = 'DEBIT'
              AND le.ledger_account_id = c.wallet_account_id
              AND le.amount = c.operation_amount
              AND le.currency = c.operation_currency
          ) AS wallet_debit_count,
          COUNT(*) FILTER (
            WHERE le.entry_type = 'CREDIT'
              AND le.ledger_account_id <> c.wallet_account_id
              AND la.owner_type = 'SYSTEM'
              AND la.account_purpose IN ('SYSTEM_CLEARING', 'SYSTEM_REVENUE', 'SYSTEM_CASH')
              AND le.amount = c.operation_amount
              AND le.currency = c.operation_currency
          ) AS destination_credit_count
        FROM captures c
        LEFT JOIN ledger_entries le ON le.journal_transaction_id = c.journal_id
        LEFT JOIN ledger_accounts la ON la.id = le.ledger_account_id
        GROUP BY c.operation_id, c.hold_id, c.journal_transaction_id,
                 c.operation_amount, c.operation_currency, c.wallet_account_id,
                 c.journal_id, c.journal_status, c.journal_currency,
                 c.journal_transaction_type, c.journal_source_module,
                 c.journal_source_reference, c.journal_posting_purpose
      )
      SELECT *
      FROM rolled
      WHERE journal_id IS NULL
         OR journal_status <> 'POSTED'
         OR journal_currency <> operation_currency
         OR journal_transaction_type <> 'PAYMENT'
         OR journal_source_module <> 'financial-hold'
         OR journal_source_reference <> operation_id::text
         OR journal_posting_purpose <> 'FINANCIAL_HOLD_CAPTURE'
         OR entry_count <> 2
         OR wallet_debit_count <> 1
         OR destination_credit_count <> 1
         OR total_debits <> operation_amount
         OR total_credits <> operation_amount
         OR total_debits <> total_credits
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'CAPTURE_JOURNAL_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'HOLD_OPERATION',
      subjectId: String(r.operation_id),
      details: {
        operation_id: String(r.operation_id),
        hold_id: String(r.hold_id),
        journal_transaction_id: r.journal_transaction_id,
        expected_journal_status: 'POSTED',
        actual_journal_status: r.journal_status,
        expected_currency: r.operation_currency,
        actual_currency: r.journal_currency,
        expected_transaction_type: 'PAYMENT',
        actual_transaction_type: r.journal_transaction_type,
        expected_source_module: 'financial-hold',
        actual_source_module: r.journal_source_module,
        expected_source_reference: String(r.operation_id),
        actual_source_reference: r.journal_source_reference,
        expected_posting_purpose: 'FINANCIAL_HOLD_CAPTURE',
        actual_posting_purpose: r.journal_posting_purpose,
        expected_entry_count: 2,
        actual_entry_count: r.entry_count,
        expected_wallet_debit_count: 1,
        actual_wallet_debit_count: r.wallet_debit_count,
        expected_destination_credit_count: 1,
        actual_destination_credit_count: r.destination_credit_count,
        expected_total_debits: r.operation_amount,
        actual_total_debits: r.total_debits,
        expected_total_credits: r.operation_amount,
        actual_total_credits: r.total_credits,
      } as Record<string, unknown>,
    }));
  }

  private async findTerminalStatusMismatches(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      SELECT id, status, terminal_reason, amount, captured_amount, released_amount,
             (amount - captured_amount - released_amount) AS remaining_amount,
             CASE WHEN status = 'ACTIVE' THEN NULL ELSE status::text END AS expected_terminal_reason
      FROM financial_holds
      WHERE NOT (
        (status='ACTIVE' AND terminal_reason IS NULL AND (amount-captured_amount-released_amount)>0)
        OR (status='SETTLED' AND COALESCE(terminal_reason::text,'')='SETTLED' AND (amount-captured_amount-released_amount)=0 AND captured_amount>0)
        OR (status='RELEASED' AND COALESCE(terminal_reason::text,'')='RELEASED' AND (amount-captured_amount-released_amount)=0 AND captured_amount=0 AND released_amount>0)
        OR (status='EXPIRED' AND COALESCE(terminal_reason::text,'')='EXPIRED' AND (amount-captured_amount-released_amount)=0 AND captured_amount=0 AND released_amount>0)
      )
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'TERMINAL_STATUS_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'FINANCIAL_HOLD',
      subjectId: String(r.id),
      details: {
        hold_id: String(r.id),
        actual_status: r.status,
        actual_terminal_reason: r.terminal_reason,
        expected_terminal_reason: r.expected_terminal_reason,
        amount: r.amount,
        captured_amount: r.captured_amount,
        released_amount: r.released_amount,
        remaining_amount: r.remaining_amount,
      } as Record<string, unknown>,
    }));
  }

  private async findExpiredActiveHolds(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      SELECT id, expires_at, status, transaction_timestamp() AS checked_at
      FROM financial_holds
      WHERE status='ACTIVE' AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'EXPIRED_ACTIVE_HOLD',
      severity: 'HIGH' as const,
      subjectType: 'FINANCIAL_HOLD',
      subjectId: String(r.id),
      details: {
        hold_id: String(r.id),
        expected_status: 'EXPIRED',
        actual_status: r.status,
        expires_at: r.expires_at,
        checked_at: r.checked_at,
      } as Record<string, unknown>,
    }));
  }

  private async findCurrencyAccountMismatches(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      SELECT fh.id, fh.currency, la.currency AS account_currency, la.owner_type, la.account_purpose
      FROM financial_holds fh
      JOIN ledger_accounts la ON la.id = fh.ledger_account_id
      WHERE fh.currency <> la.currency
         OR la.owner_type <> 'CUSTOMER'
         OR la.account_purpose <> 'SPENDABLE_WALLET'
      LIMIT ${limit}
    `);
    return (rows.rows as any[]).map((r) => ({
      type: 'HOLD_ACCOUNT_RELATIONSHIP_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'FINANCIAL_HOLD',
      subjectId: String(r.id),
      details: {
        hold_id: String(r.id),
        expected_currency: r.currency,
        actual_account_currency: r.account_currency,
        expected_owner_type: 'CUSTOMER',
        actual_owner_type: r.owner_type,
        expected_account_purpose: 'SPENDABLE_WALLET',
        actual_account_purpose: r.account_purpose,
      } as Record<string, unknown>,
    }));
  }
  private async findOperationSequenceMismatches(tx: DatabaseExecutor, limit: number) {
    const rows = await tx.execute(sql`
      WITH ordered AS (
        SELECT
          ho.id, ho.hold_id, ho.operation_type, ho.amount, ho.sequence_number,
          ho.resulting_status, ho.journal_transaction_id, ho.created_at,
          fh.amount AS hold_amount, fh.captured_amount, fh.released_amount,
          fh.status AS hold_status, fh.terminal_reason, fh.expires_at,
          COALESCE(SUM(CASE WHEN ho.operation_type='CAPTURE' THEN ho.amount ELSE 0::bigint END)
            OVER (PARTITION BY ho.hold_id ORDER BY ho.sequence_number, ho.id
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW), 0) AS cap,
          COALESCE(SUM(CASE WHEN ho.operation_type IN ('RELEASE','EXPIRE') THEN ho.amount ELSE 0::bigint END)
            OVER (PARTITION BY ho.hold_id ORDER BY ho.sequence_number, ho.id
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW), 0) AS rel,
          LAG(ho.sequence_number) OVER (PARTITION BY ho.hold_id ORDER BY ho.sequence_number, ho.id) AS prev_seq,
          ROW_NUMBER() OVER (PARTITION BY ho.hold_id ORDER BY ho.sequence_number, ho.id) AS rn,
          COUNT(*) OVER (PARTITION BY ho.hold_id) AS op_count,
          COUNT(*) FILTER (WHERE ho.operation_type='PLACE')
            OVER (PARTITION BY ho.hold_id) AS place_count,
          ROW_NUMBER() OVER (PARTITION BY ho.hold_id ORDER BY ho.sequence_number DESC, ho.id DESC) AS rn_desc
        FROM hold_operations ho
        JOIN financial_holds fh ON fh.id = ho.hold_id
      ), derived AS (
        SELECT *,
          (hold_amount - cap - rel) AS remaining_after,
          CASE
            WHEN operation_type='PLACE' THEN 'ACTIVE'::financial_hold_status
            WHEN (hold_amount - cap - rel) > 0 THEN 'ACTIVE'::financial_hold_status
            WHEN operation_type='EXPIRE' AND cap > 0 THEN 'SETTLED'::financial_hold_status
            WHEN operation_type='EXPIRE' THEN 'EXPIRED'::financial_hold_status
            WHEN cap > 0 THEN 'SETTLED'::financial_hold_status
            ELSE 'RELEASED'::financial_hold_status
          END AS expected_status
        FROM ordered
      ), sequenced AS (
        SELECT *,
          COALESCE(SUM(CASE WHEN expected_status <> 'ACTIVE' THEN 1 ELSE 0 END)
            OVER (PARTITION BY hold_id ORDER BY rn
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS prior_terminal,
          CASE
            WHEN expected_status = 'ACTIVE' THEN NULL
            ELSE expected_status::text
          END AS expected_terminal_reason
        FROM derived
      )
      SELECT id, hold_id, operation_type, sequence_number, resulting_status, expected_status,
             amount, hold_amount, cap, rel, remaining_after, journal_transaction_id,
             hold_status, terminal_reason, prior_terminal, place_count, op_count,
             rn_desc, expected_terminal_reason
      FROM sequenced
      WHERE resulting_status IS DISTINCT FROM expected_status
         OR (rn=1 AND operation_type <> 'PLACE')
         OR (operation_type='PLACE' AND rn<>1)
         OR (operation_type='PLACE' AND amount <> hold_amount)
         OR (prev_seq IS NOT NULL AND sequence_number <= prev_seq)
         OR prior_terminal > 0
         OR (operation_type='CAPTURE' AND journal_transaction_id IS NULL)
         OR (operation_type IN ('PLACE','RELEASE','EXPIRE') AND journal_transaction_id IS NOT NULL)
         OR (operation_type='EXPIRE' AND (expires_at IS NULL OR created_at < expires_at))
         OR (operation_type='EXPIRE' AND remaining_after <> 0)
         OR (operation_type IN ('CAPTURE','RELEASE') AND remaining_after < 0)
         OR cap < 0 OR rel < 0 OR cap + rel > hold_amount
         OR place_count <> 1
         -- Final replayed operation must agree with the stored hold row.
         OR (rn_desc = 1 AND hold_status IS DISTINCT FROM expected_status)
         OR (rn_desc = 1 AND terminal_reason::text IS DISTINCT FROM expected_terminal_reason)
         OR (rn_desc = 1 AND cap <> captured_amount)
         OR (rn_desc = 1 AND rel <> released_amount)
         OR (rn_desc = 1 AND remaining_after <> (hold_amount - captured_amount - released_amount))
      LIMIT ${limit}
    `);

    const operationDiscrepancies = (rows.rows as any[]).map((r) => ({
      type: 'HOLD_OPERATION_HISTORY_MISMATCH',
      severity: 'CRITICAL' as const,
      subjectType: 'HOLD_OPERATION',
      subjectId: String(r.id),
      details: {
        operation_id: String(r.id),
        hold_id: String(r.hold_id),
        operation_type: r.operation_type,
        sequence_number: r.sequence_number,
        expected_resulting_status: r.expected_status,
        actual_resulting_status: r.resulting_status,
        operation_count: r.op_count,
        place_operation_count: r.place_count,
        cap: r.cap,
        rel: r.rel,
        remaining_after: r.remaining_after,
        hold_amount: r.hold_amount,
        hold_status: r.hold_status,
        terminal_reason: r.terminal_reason,
        prior_terminal_operations: r.prior_terminal,
      } as Record<string, unknown>,
    }));

    // A hold that has no history at all is also a missing-operation defect.
    const noOperationRows = await tx.execute(sql`
      SELECT fh.id
      FROM financial_holds fh
      WHERE NOT EXISTS (
        SELECT 1 FROM hold_operations ho WHERE ho.hold_id = fh.id
      )
      LIMIT ${limit}
    `);

    const missingOperationDiscrepancies = (noOperationRows.rows as any[]).map(
      (r) => ({
        type: 'HOLD_OPERATION_HISTORY_MISMATCH',
        severity: 'CRITICAL' as const,
        subjectType: 'FINANCIAL_HOLD',
        subjectId: String(r.id),
        details: {
          hold_id: String(r.id),
          expected_operation_count: '>= 1',
          actual_operation_count: 0,
        } as Record<string, unknown>,
      }),
    );

    return [...operationDiscrepancies, ...missingOperationDiscrepancies];
  }

}
