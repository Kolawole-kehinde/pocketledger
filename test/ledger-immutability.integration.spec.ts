import type { Pool } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  createLedgerFixture,
  createServices,
  createTestDb,
  createTestPool,
  posting,
  readJournalAndEntries,
  TEST_DATABASE_URL,
  type LedgerFixture,
} from './ledger-test-support.js';
import {
  createFinancialHoldFixture,
  createFinancialHoldServices,
  placeHoldRequest,
  type FinancialHoldFixture,
  type FinancialHoldServices,
} from './financial-hold-test-support.js';

describe.skipIf(!TEST_DATABASE_URL)(
  'Posted financial records are immutable (real PostgreSQL)',
  () => {
    let pool: Pool;

    beforeAll(() => {
      pool = createTestPool(10);
    });

    afterAll(async () => {
      await pool.end();
    });

    describe('journal transactions and ledger entries', () => {
      let fixture: LedgerFixture;
      let services: ReturnType<typeof createServices>;

      beforeEach(async () => {
        fixture = await createLedgerFixture(pool);
        services = createServices(createTestDb(pool));
      });

      afterEach(async () => {
        await fixture.cleanup();
      });

      it('rejects updates and deletes of a posted journal and its entries', async () => {
        const input = posting(fixture);
        await services.journalService.createPostingJournal(input);

        const persisted = await readJournalAndEntries(
          pool,
          input.sourceReference,
        );
        expect(persisted.journal).toBeDefined();
        expect(persisted.entries.length).toBeGreaterThan(0);

        const journalId = persisted.journal!.id as string;
        const entryId = persisted.entries[0].id as string;

        await expect(
          pool.query(
            `UPDATE journal_transactions SET posted_at = posted_at WHERE id = $1`,
            [journalId],
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(`DELETE FROM journal_transactions WHERE id = $1`, [
            journalId,
          ]),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(
            `UPDATE ledger_entries SET amount = amount WHERE id = $1`,
            [entryId],
          ),
        ).rejects.toMatchObject({ code: '23514' });

        await expect(
          pool.query(`DELETE FROM ledger_entries WHERE id = $1`, [entryId]),
        ).rejects.toMatchObject({ code: '23514' });

        const after = await readJournalAndEntries(pool, input.sourceReference);
        expect(after.journal).toMatchObject({ status: 'POSTED' });
        expect(after.entries).toHaveLength(persisted.entries.length);
      });
    });

    describe('hold operations', () => {
      let fixture: FinancialHoldFixture;
      let services: FinancialHoldServices;

      beforeEach(async () => {
        fixture = await createFinancialHoldFixture(pool);
        services = createFinancialHoldServices(pool);
      });

      afterEach(async () => {
        await fixture.cleanup();
      });

      it('rejects deleting a recorded hold operation', async () => {
        const hold = await services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId),
        );

        const operations = await pool.query(
          `SELECT id FROM hold_operations WHERE hold_id = $1`,
          [hold.holdId],
        );
        expect(operations.rowCount).toBe(1);

        await expect(
          pool.query(`DELETE FROM hold_operations WHERE id = $1`, [
            operations.rows[0].id,
          ]),
        ).rejects.toMatchObject({ code: '23514' });
      });
    });
  },
);
