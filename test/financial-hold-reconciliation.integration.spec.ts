import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { TEST_DATABASE_URL } from './ledger-test-support.js';
import {
  captureHoldRequest,
  createFinancialHoldFixture,
  createFinancialHoldServices,
  forceHoldExpiry,
  placeHoldRequest,
  readHoldById,
  releaseHoldRequest,
  type FinancialHoldFixture,
  type FinancialHoldServices,
} from './financial-hold-test-support.js';

const SUITE_TIMEOUT = 180_000;
const TEST_TIMEOUT = 60_000;

function databaseUrl(base: URL, databaseName: string): string {
  const url = new URL(base.toString());
  url.pathname = `/${databaseName}`;
  return url.toString();
}

/**
 * Runs a single statement with a named trigger disabled, then restores it even
 * when the statement fails. The reconciliation suite runs on a disposable
 * database so simulating corrupt history cannot leak into shared state.
 */
async function withoutTrigger<T>(
  pool: Pool,
  table: string,
  trigger: string,
  fn: () => Promise<T>,
): Promise<T> {
  await pool.query(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
  try {
    return await fn();
  } finally {
    await pool.query(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
  }
}

const TERMINAL_REASON_CONSTRAINT = `
  ALTER TABLE financial_holds
  ADD CONSTRAINT financial_holds_terminal_reason_consistency_check CHECK (
    (status = 'ACTIVE'::financial_hold_status AND terminal_reason IS NULL)
    OR (status = 'SETTLED'::financial_hold_status AND terminal_reason = 'SETTLED'::financial_hold_terminal_reason)
    OR (status = 'RELEASED'::financial_hold_status AND terminal_reason = 'RELEASED'::financial_hold_terminal_reason)
    OR (status = 'EXPIRED'::financial_hold_status AND terminal_reason = 'EXPIRED'::financial_hold_terminal_reason)
  )
`;

describe.skipIf(!TEST_DATABASE_URL)(
  'Financial Hold reconciliation with real PostgreSQL transactions',
  () => {
    let admin: Pool;
    let pool: Pool;
    let databaseName: string;
    let fixture: FinancialHoldFixture;
    let services: FinancialHoldServices;

    beforeAll(async () => {
      const base = new URL(TEST_DATABASE_URL!);
      admin = new Pool({
        connectionString: databaseUrl(base, 'postgres'),
        max: 2,
      });
      databaseName =
        'tmp_pl_recon_' + randomUUID().replace(/-/g, '').slice(0, 10);
      await admin.query(`CREATE DATABASE "${databaseName}"`);

      pool = new Pool({
        connectionString: databaseUrl(base, databaseName),
        max: 10,
      });
      // Replays the current worktree migrations, including 0030, so every
      // detector is verified against the tightened constraints and triggers.
      await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
    }, SUITE_TIMEOUT);

    afterAll(async () => {
      await pool?.end().catch(() => undefined);
      if (admin) {
        await admin
          .query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
          .catch(() => undefined);
        await admin.end().catch(() => undefined);
      }
    });

    beforeEach(async () => {
      fixture = await createFinancialHoldFixture(pool);
      services = createFinancialHoldServices(pool);
    });

    afterEach(async () => {
      await fixture.cleanup();
    });

    async function reconcile() {
      const report = await services.reconciliationService.reconcile(200);
      return report.discrepancies;
    }

    async function captureOperationId(holdId: string): Promise<string> {
      const { rows } = await pool.query(
        `SELECT id FROM hold_operations
         WHERE hold_id = $1 AND operation_type = 'CAPTURE'
         LIMIT 1`,
        [holdId],
      );
      return rows[0].id as string;
    }

    it(
      'reports no discrepancy for a healthy partial-capture release lifecycle',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );
        await services.service.captureHold(
          captureHoldRequest(fixture, placed.holdId, { amount: 400n }),
        );
        await services.service.releaseHold(
          releaseHoldRequest(placed.holdId, { amount: 600n }),
        );

        expect(await reconcile()).toEqual([]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects HELD_AMOUNT_MISMATCH when reservation projection drifts',
      async () => {
        await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );

        await pool.query(
          `UPDATE ledger_account_balances
           SET held_amount = held_amount + 1
           WHERE ledger_account_id = $1`,
          [fixture.walletAId],
        );

        expect(await reconcile()).toEqual([
          {
            type: 'HELD_AMOUNT_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'LEDGER_ACCOUNT',
            subjectId: fixture.walletAId,
            details: {
              ledger_account_id: fixture.walletAId,
              expected_held_amount: '1000',
              actual_held_amount: '1001',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects PROJECTION_MISMATCH when posted totals/balance drift',
      async () => {
        await pool.query(
          `UPDATE ledger_account_balances
           SET total_credits = total_credits + 1,
               posted_balance = posted_balance + 1
           WHERE ledger_account_id = $1`,
          [fixture.walletAId],
        );

        expect(await reconcile()).toEqual([
          {
            type: 'PROJECTION_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'LEDGER_ACCOUNT',
            subjectId: fixture.walletAId,
            details: {
              ledger_account_id: fixture.walletAId,
              projection_missing: false,
              expected_total_debits: '0',
              actual_total_debits: '0',
              expected_total_credits: '1000000',
              actual_total_credits: '1000001',
              expected_posted_balance: '1000000',
              actual_posted_balance: '1000001',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects PROJECTION_MISMATCH when posted entries exist but projection row is missing',
      async () => {
        await pool.query(
          `DELETE FROM ledger_account_balances WHERE ledger_account_id = $1`,
          [fixture.walletAId],
        );

        const discrepancies = await reconcile();
        expect(discrepancies).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'PROJECTION_MISMATCH',
              subjectType: 'LEDGER_ACCOUNT',
              subjectId: fixture.walletAId,
              details: expect.objectContaining({
                ledger_account_id: fixture.walletAId,
                projection_missing: true,
                expected_total_credits: '1000000',
                expected_posted_balance: '1000000',
              }),
            }),
          ]),
        );
      },
      TEST_TIMEOUT,
    );

    it(
      'detects PROJECTION_MISMATCH when a projection exists but no posted entries exist',
      async () => {
        // funding account has no posted entries; create a bogus non-zero projection row.
        await pool.query(
          `INSERT INTO ledger_account_balances (ledger_account_id, total_debits, total_credits, posted_balance, held_amount, updated_at)
           VALUES ($1, 50, 0, 50, 0, clock_timestamp())
           ON CONFLICT (ledger_account_id) DO UPDATE SET total_debits=50, total_credits=0, posted_balance=50`,
          [fixture.captureDestinationId],
        );

        const discrepancies = await reconcile();
        expect(discrepancies).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'PROJECTION_MISMATCH',
              subjectType: 'LEDGER_ACCOUNT',
              subjectId: fixture.captureDestinationId,
              details: expect.objectContaining({
                ledger_account_id: fixture.captureDestinationId,
                projection_missing: false,
                expected_total_debits: '0',
                expected_total_credits: '0',
                expected_posted_balance: '0',
                actual_total_debits: '50',
                actual_posted_balance: '50',
              }),
            }),
          ]),
        );
      },
      TEST_TIMEOUT,
    );

    it(
      'detects PROJECTION_MISMATCH when a ledger account has no projection row and no posted entries',
      async () => {
        // captureDestinationId has no posted entries and no projection row by default.
        const row = await pool.query(
          `SELECT 1 FROM ledger_account_balances WHERE ledger_account_id=$1`,
          [fixture.captureDestinationId],
        );
        expect(row.rows.length).toBe(0);

        const discrepancies = await reconcile();
        expect(discrepancies).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'PROJECTION_MISMATCH',
              subjectType: 'LEDGER_ACCOUNT',
              subjectId: fixture.captureDestinationId,
              details: expect.objectContaining({
                ledger_account_id: fixture.captureDestinationId,
                projection_missing: true,
                expected_total_debits: '0',
                expected_total_credits: '0',
                expected_posted_balance: '0',
              }),
            }),
          ]),
        );
      },
      TEST_TIMEOUT,
    );

    it(
      'detects HOLD_AGGREGATE_MISMATCH when hold amounts diverge from history',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );
        await services.service.captureHold(
          captureHoldRequest(fixture, placed.holdId, { amount: 400n }),
        );

        // Corrupt only the hold aggregate and keep the reservation projection
        // in step so the held-amount detector does not also fire.
        await pool.query(
          `UPDATE financial_holds SET captured_amount = 401 WHERE id = $1`,
          [placed.holdId],
        );
        await pool.query(
          `UPDATE ledger_account_balances
           SET held_amount = held_amount - 1
           WHERE ledger_account_id = $1`,
          [fixture.walletAId],
        );

        expect(await reconcile()).toEqual([
          {
            type: 'HOLD_AGGREGATE_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'FINANCIAL_HOLD',
            subjectId: placed.holdId,
            details: {
              hold_id: placed.holdId,
              hold_amount: '1000',
              expected_captured_amount: '400',
              actual_captured_amount: '401',
              expected_released_amount: '0',
              actual_released_amount: '0',
              remaining_amount: '599',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects CAPTURE_JOURNAL_MISMATCH when a capture points at the wrong journal',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );
        await services.service.captureHold(
          captureHoldRequest(fixture, placed.holdId, { amount: 400n }),
        );

        const operationId = await captureOperationId(placed.holdId);
        const opening = await pool.query(
          `SELECT id FROM journal_transactions
           WHERE currency = $1
             AND source_module = 'financial-hold-test-fixture'
             AND source_reference LIKE '%-open-a'
           LIMIT 1`,
          [fixture.currencyCode],
        );
        const openingJournalId = opening.rows[0].id as string;

        // A balanced, POSTED journal that is not the capture journal: the
        // capture's own journal remains untouched, so only the linkage
        // detector can fire.
        await withoutTrigger(
          pool,
          'hold_operations',
          'hold_operations_immutable',
          async () => {
            await pool.query(
              `UPDATE hold_operations
               SET journal_transaction_id = $1
               WHERE id = $2`,
              [openingJournalId, operationId],
            );
          },
        );

        expect(await reconcile()).toEqual([
          {
            type: 'CAPTURE_JOURNAL_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'HOLD_OPERATION',
            subjectId: operationId,
            details: {
              operation_id: operationId,
              hold_id: placed.holdId,
              journal_transaction_id: openingJournalId,
              expected_journal_status: 'POSTED',
              actual_journal_status: 'POSTED',
              expected_currency: fixture.currencyCode,
              actual_currency: fixture.currencyCode,
              expected_entry_count: 2,
              actual_entry_count: '2',
              expected_wallet_debit_count: 1,
              actual_wallet_debit_count: '0',
              expected_destination_credit_count: 1,
              actual_destination_credit_count: '0',
              expected_total_debits: '400',
              actual_total_debits: '1000000',
              expected_total_credits: '400',
              actual_total_credits: '1000000',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects TERMINAL_STATUS_MISMATCH when terminal reason is missing',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );
        await services.service.releaseHold(
          releaseHoldRequest(placed.holdId, { amount: 1_000n }),
        );

        // The shape check constraint normally makes this corruption
        // impossible; drop it only in the disposable database so the
        // reconciliation invariant itself is exercised.
        await pool.query(
          `ALTER TABLE financial_holds DROP CONSTRAINT financial_holds_terminal_reason_consistency_check`,
        );
        try {
          await pool.query(
            `UPDATE financial_holds SET terminal_reason = NULL WHERE id = $1`,
            [placed.holdId],
          );

          expect(await reconcile()).toEqual([
            {
              type: 'TERMINAL_STATUS_MISMATCH',
              severity: 'CRITICAL',
              subjectType: 'FINANCIAL_HOLD',
              subjectId: placed.holdId,
              details: {
                hold_id: placed.holdId,
                actual_status: 'RELEASED',
                actual_terminal_reason: null,
                expected_terminal_reason: 'RELEASED',
                amount: '1000',
                captured_amount: '0',
                released_amount: '1000',
                remaining_amount: '0',
              },
            },
          ]);
        } finally {
          await pool.query(
            `UPDATE financial_holds SET terminal_reason = 'RELEASED' WHERE id = $1`,
            [placed.holdId],
          );
          await pool.query(TERMINAL_REASON_CONSTRAINT);
        }
      },
      TEST_TIMEOUT,
    );

    it(
      'detects EXPIRED_ACTIVE_HOLD when a due hold has not been expired',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
            expiresAt: new Date(Date.now() + 60_000),
          }),
        );
        await forceHoldExpiry(pool, placed.holdId);
        const stored = await readHoldById(pool, placed.holdId);

        const discrepancies = await reconcile();
        expect(discrepancies).toHaveLength(1);
        expect(discrepancies[0]).toMatchObject({
          type: 'EXPIRED_ACTIVE_HOLD',
          severity: 'HIGH',
          subjectType: 'FINANCIAL_HOLD',
          subjectId: placed.holdId,
          details: {
            hold_id: placed.holdId,
            expected_status: 'EXPIRED',
            actual_status: 'ACTIVE',
            expires_at: expect.any(String),
            checked_at: expect.any(String),
          },
        });
        const details = discrepancies[0].details;
        const expiresAt = new Date(details.expires_at as string);
        const checkedAt = new Date(details.checked_at as string);
        expect(expiresAt.getTime()).toBe(stored!.expiresAt!.getTime());
        expect(checkedAt.getTime()).toBeGreaterThanOrEqual(
          expiresAt.getTime(),
        );
      },
      TEST_TIMEOUT,
    );

    it(
      'detects HOLD_OPERATION_HISTORY_MISMATCH when final status/terminal reason disagrees with replayed history but amounts match',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );

        // Amounts are valid and match operation history; only final status/reason are wrong.
        await pool.query(
          `ALTER TABLE financial_holds DROP CONSTRAINT IF EXISTS financial_holds_terminal_reason_consistency_check`,
        );
        await pool.query(
          `UPDATE financial_holds
           SET status = 'RELEASED', terminal_reason = 'RELEASED'
           WHERE id = $1`,
          [placed.holdId],
        );

        const discrepancies = await reconcile();
        expect(discrepancies).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'TERMINAL_STATUS_MISMATCH',
              subjectType: 'FINANCIAL_HOLD',
              subjectId: placed.holdId,
            }),
            expect.objectContaining({
              type: 'HOLD_OPERATION_HISTORY_MISMATCH',
              subjectType: 'HOLD_OPERATION',
              details: expect.objectContaining({
                hold_id: placed.holdId,
                expected_resulting_status: 'ACTIVE',
                hold_status: 'RELEASED',
                terminal_reason: 'RELEASED',
              }),
            }),
          ]),
        );

        await pool.query(TERMINAL_REASON_CONSTRAINT);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects HOLD_OPERATION_HISTORY_MISMATCH when resulting status is wrong',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );
        await services.service.captureHold(
          captureHoldRequest(fixture, placed.holdId, { amount: 400n }),
        );
        const operationId = await captureOperationId(placed.holdId);

        await withoutTrigger(
          pool,
          'hold_operations',
          'hold_operations_immutable',
          async () => {
            await pool.query(
              `UPDATE hold_operations SET resulting_status = 'SETTLED' WHERE id = $1`,
              [operationId],
            );
          },
        );

        expect(await reconcile()).toEqual([
          {
            type: 'HOLD_OPERATION_HISTORY_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'HOLD_OPERATION',
            subjectId: operationId,
            details: {
              operation_id: operationId,
              hold_id: placed.holdId,
              operation_type: 'CAPTURE',
              sequence_number: 2,
              expected_resulting_status: 'ACTIVE',
              actual_resulting_status: 'SETTLED',
              operation_count: '2',
              place_operation_count: '1',
              cap: '400',
              rel: '0',
              remaining_after: '600',
              hold_amount: '1000',
              hold_status: 'ACTIVE',
              terminal_reason: null,
              prior_terminal_operations: '0',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects HOLD_OPERATION_HISTORY_MISMATCH when a hold has no history',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );

        await withoutTrigger(
          pool,
          'hold_operations',
          'hold_operations_immutable',
          async () => {
            await pool.query(
              `DELETE FROM hold_operations WHERE hold_id = $1`,
              [placed.holdId],
            );
          },
        );

        expect(await reconcile()).toEqual([
          {
            type: 'HOLD_OPERATION_HISTORY_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'FINANCIAL_HOLD',
            subjectId: placed.holdId,
            details: {
              hold_id: placed.holdId,
              expected_operation_count: '>= 1',
              actual_operation_count: 0,
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects HOLD_ACCOUNT_RELATIONSHIP_MISMATCH when the wallet stops being spendable',
      async () => {
        const placed = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, {
            amount: 1_000n,
            reference: randomUUID(),
          }),
        );
        await services.service.releaseHold(
          releaseHoldRequest(placed.holdId, { amount: 1_000n }),
        );

        // Wallet B carries no hold when its purpose changes, so the reverse
        // compatibility trigger permits the update. The hold is then moved to
        // the now-incompatible account with the forward trigger disabled.
        await pool.query(
          `UPDATE ledger_accounts
           SET account_purpose = 'LOCKED_SAVINGS'
           WHERE id = $1`,
          [fixture.walletBId],
        );
        await withoutTrigger(
          pool,
          'financial_holds',
          'financial_holds_account_purpose_check',
          async () => {
            await pool.query(
              `UPDATE financial_holds SET ledger_account_id = $1 WHERE id = $2`,
              [fixture.walletBId, placed.holdId],
            );
          },
        );

        expect(await reconcile()).toEqual([
          {
            type: 'HOLD_ACCOUNT_RELATIONSHIP_MISMATCH',
            severity: 'CRITICAL',
            subjectType: 'FINANCIAL_HOLD',
            subjectId: placed.holdId,
            details: {
              hold_id: placed.holdId,
              expected_currency: fixture.currencyCode,
              actual_account_currency: fixture.currencyCode,
              expected_owner_type: 'CUSTOMER',
              actual_owner_type: 'CUSTOMER',
              expected_account_purpose: 'SPENDABLE_WALLET',
              actual_account_purpose: 'LOCKED_SAVINGS',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );

    it(
      'detects UNBALANCED_JOURNAL while projections remain consistent',
      async () => {
        const accounts = await pool.query(
          `SELECT id, account_purpose FROM ledger_accounts WHERE currency = $1`,
          [fixture.currencyCode],
        );
        const fundingId = accounts.rows.find(
          (row) => row.account_purpose === 'SYSTEM_CASH',
        ).id as string;

        const journalId = randomUUID();
        await pool.query(
          `INSERT INTO journal_transactions
             (id, reference, transaction_type, status, currency, description,
              source_module, source_reference, posting_purpose, posted_at, created_at)
           VALUES ($1, $2, 'ADJUSTMENT', 'POSTED', $3, $4,
                   'reconciliation-test', $5, 'RECONCILIATION_TEST_FIXTURE',
                   clock_timestamp(), clock_timestamp())`,
          [
            journalId,
            `JTO-${randomUUID().slice(0, 30)}`,
            fixture.currencyCode,
            'Unbalanced reconciliation fixture',
            randomUUID(),
          ],
        );
        await pool.query(
          `INSERT INTO ledger_entries
             (id, journal_transaction_id, ledger_account_id, entry_type, amount,
              currency, sequence_number, created_at)
           VALUES
             ($1, $2, $3, 'DEBIT', 100, $4, 1, clock_timestamp()),
             ($5, $2, $6, 'CREDIT', 99, $4, 2, clock_timestamp())`,
          [
            randomUUID(),
            journalId,
            fundingId,
            fixture.currencyCode,
            randomUUID(),
            fixture.captureDestinationId,
          ],
        );

        // Advance the projections in step with the entries so only the
        // journal balance detector observes a discrepancy.
        await pool.query(
          `UPDATE ledger_account_balances
           SET total_debits = total_debits + 100,
               posted_balance = posted_balance + 100
           WHERE ledger_account_id = $1`,
          [fundingId],
        );
        await pool.query(
          `UPDATE ledger_account_balances
           SET total_credits = total_credits + 99,
               posted_balance = posted_balance + 99
           WHERE ledger_account_id = $1`,
          [fixture.captureDestinationId],
        );

        expect(await reconcile()).toEqual([
          {
            type: 'UNBALANCED_JOURNAL',
            severity: 'CRITICAL',
            subjectType: 'JOURNAL_TRANSACTION',
            subjectId: journalId,
            details: {
              journal_transaction_id: journalId,
              currency: fixture.currencyCode,
              expected_total: '99',
              actual_total: '100',
              total_debits: '100',
              total_credits: '99',
            },
          },
        ]);
      },
      TEST_TIMEOUT,
    );
  },
);
