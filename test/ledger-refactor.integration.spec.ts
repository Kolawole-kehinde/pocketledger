import { sql } from 'drizzle-orm';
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
  readBalance,
  readJournalAndEntries,
  TEST_DATABASE_URL,
  type LedgerFixture,
} from './ledger-test-support.js';

describe.skipIf(!TEST_DATABASE_URL)(
  'postJournalWithinTransaction composition (real PostgreSQL)',
  () => {
    let pool: Pool;
    let fixture: LedgerFixture;
    let services: ReturnType<typeof createServices>;

    beforeAll(() => {
      pool = createTestPool(20);
    });

    afterAll(async () => {
      await pool.end();
    });

    beforeEach(async () => {
      fixture = await createLedgerFixture(pool);
      services = createServices(createTestDb(pool));
    });

    afterEach(async () => {
      await fixture.cleanup();
    });

    it('posts through a supplied transaction and commits with the outer transaction', async () => {
      const db = createTestDb(pool);
      const input = posting(fixture);

      const journal = await db.transaction((tx) =>
        services.journalService.postJournalWithinTransaction(tx, input),
      );

      expect(journal.status).toBe('POSTED');
      expect(await readJournalAndEntries(pool, input.sourceReference)).toMatchObject({
        journal: { status: 'POSTED' },
      });
      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        totalDebits: 0n,
        totalCredits: 1_000n,
        postedBalance: 1_000n,
        version: 1n,
      });
    });

    it('does not commit independently when the outer transaction rolls back', async () => {
      const db = createTestDb(pool);
      const input = posting(fixture);

      await expect(
        db.transaction(async (tx) => {
          await services.journalService.postJournalWithinTransaction(tx, input);
          throw new Error('outer workflow failed');
        }),
      ).rejects.toThrow('outer workflow failed');

      expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
        journal: undefined,
        entries: [],
      });
      expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
      expect(await readBalance(pool, fixture.systemCashId)).toBeUndefined();
    });

    it('rolls back two composed postings when a later outer step fails', async () => {
      const db = createTestDb(pool);
      const first = posting(fixture);
      const second = posting(fixture);

      await expect(
        db.transaction(async (tx) => {
          await services.journalService.postJournalWithinTransaction(tx, first);
          await services.journalService.postJournalWithinTransaction(tx, second);
          throw new Error('capture failed after both postings');
        }),
      ).rejects.toThrow('capture failed after both postings');

      for (const input of [first, second]) {
        expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
          journal: undefined,
          entries: [],
        });
      }
      expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
      expect(await readBalance(pool, fixture.systemCashId)).toBeUndefined();
    });

    it('sees account changes made inside the caller transaction', async () => {
      const db = createTestDb(pool);
      const input = posting(fixture);

      await expect(
        db.transaction(async (tx) => {
          await tx.execute(
            sql`DELETE FROM ledger_accounts WHERE id = ${fixture.walletId}`,
          );
          return services.journalService.postJournalWithinTransaction(tx, input);
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          message: 'One or more ledger accounts were not found.',
          missingAccountIds: [fixture.walletId],
        }),
      });

      // The outer transaction rolled back, so the account is still available.
      expect(
        await services.journalRepository.findLedgerAccountsByIds([
          fixture.walletId,
        ]),
      ).toHaveLength(1);
    });

    it('translates duplicate posting without committing an outer transaction', async () => {
      const db = createTestDb(pool);
      await services.journalService.createPostingJournal(posting(fixture));
      const duplicate = posting(fixture);

      // Reuse the already-posted source operation by reading it back.
      const { rows } = await pool.query(
        `SELECT source_module, source_reference, posting_purpose
         FROM journal_transactions WHERE currency = $1 LIMIT 1`,
        [fixture.currencyCode],
      );
      const posted = rows[0];
      duplicate.sourceModule = posted.source_module;
      duplicate.sourceReference = posted.source_reference;
      duplicate.postingPurpose = posted.posting_purpose;

      await expect(
        db.transaction((tx) =>
          services.journalService.postJournalWithinTransaction(tx, duplicate),
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'DUPLICATE_JOURNAL_POSTING' }),
      });

      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        version: 1n,
        totalCredits: 1_000n,
      });
    });

    it('works when the caller already holds the account locks', async () => {
      const db = createTestDb(pool);
      const input = posting(fixture);

      const journal = await db.transaction((tx) =>
        services.journalRepository
          .lockLedgerAccountsByIds(tx, [
            fixture.systemCashId,
            fixture.walletId,
          ])
          .then(() =>
            services.journalService.postJournalWithinTransaction(tx, input),
          ),
      );

      expect(journal.status).toBe('POSTED');
      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        version: 1n,
        postedBalance: 1_000n,
      });
    });

    it('serialises a composed posting with a direct posting on the same accounts', async () => {
      const db = createTestDb(pool);
      const composed = posting(fixture, {
        entries: [
          { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 300n },
          { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 300n },
        ],
      });
      const direct = posting(fixture, {
        entries: [
          { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 500n },
          { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 500n },
        ],
      });

      const results = await Promise.all([
        db.transaction((tx) =>
          services.journalService.postJournalWithinTransaction(tx, composed),
        ),
        services.journalService.createPostingJournal(direct),
      ]);

      expect(results.map((journal) => journal.status)).toEqual([
        'POSTED',
        'POSTED',
      ]);
      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        totalDebits: 0n,
        totalCredits: 800n,
        postedBalance: 800n,
        version: 2n,
      });
    });

    it('rolls back when authoritative system account configuration is missing', async () => {
      const db = createTestDb(pool);
      const original =
        services.journalRepository.findAllowNegativeBalanceByDefinitionIds.bind(
          services.journalRepository,
        );
      services.journalRepository.findAllowNegativeBalanceByDefinitionIds =
        (async () => new Map()) as typeof original;
      const input = posting(fixture);

      try {
        await expect(
          db.transaction((tx) =>
            services.journalService.postJournalWithinTransaction(tx, input),
          ),
        ).rejects.toMatchObject({
          response: expect.objectContaining({
            code: 'SYSTEM_ACCOUNT_DEFINITION_MISSING',
          }),
        });
      } finally {
        services.journalRepository.findAllowNegativeBalanceByDefinitionIds =
          original;
      }

      expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
        journal: undefined,
        entries: [],
      });
      expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
    });
  },
);
