import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BalanceProjectionMissingException } from '../src/modules/ledger/errors/balance.errors.js';
import {
  createLedgerFixture,
  createServices,
  createTestDb,
  createTestPool,
  readBalance,
  TEST_DATABASE_URL,
  type LedgerFixture,
} from './ledger-test-support.js';

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();

  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for the blocked query to finish');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Unwraps DrizzleQueryError and asserts the underlying PostgreSQL SQLSTATE. */
async function expectSqlState(promise: Promise<unknown>, code: string) {
  try {
    await promise;
    throw new Error(`Expected SQLSTATE ${code}, but the operation succeeded`);
  } catch (error) {
    const wrapped = error as { cause?: { code?: string }; code?: string };
    expect(wrapped.cause?.code ?? wrapped.code).toBe(code);
  }
}

describe.skipIf(!TEST_DATABASE_URL)('Journal and Balance repository integration (real PostgreSQL)', () => {
  let pool: Pool;
  let fixture: LedgerFixture;
  let services: ReturnType<typeof createServices>;

  beforeAll(() => {
    pool = createTestPool();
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

  describe('JournalTransactionRepository', () => {
    it('finds accounts by id, omits missing ids and returns [] for empty input', async () => {
      const found = await services.journalRepository.findLedgerAccountsByIds([
        fixture.walletId,
        randomUUID(),
      ]);

      expect(found.map((account) => account.id)).toEqual([fixture.walletId]);
      expect(
        await services.journalRepository.findLedgerAccountsByIds([]),
      ).toEqual([]);
    });

    it('locks accounts for update inside a transaction, de-duplicates and orders by id', async () => {
      const db = createTestDb(pool);
      const secondClient = await pool.connect();

      try {
        // Baseline: the same query finishes quickly when no lock is held.
        const started = Date.now();
        await secondClient.query(
          `SELECT id FROM ledger_accounts WHERE id = ANY($1::uuid[]) FOR UPDATE`,
          [[fixture.walletId]],
        );
        expect(Date.now() - started).toBeLessThan(300);

        let lockQueryFinished = false;

        await db.transaction(async (tx) => {
          const locked = await services.journalRepository.lockLedgerAccountsByIds(
            tx,
            [fixture.systemRevenueId, fixture.walletId, fixture.systemRevenueId],
          );

          expect(locked.map((account) => account.id)).toEqual(
            [fixture.systemRevenueId, fixture.walletId].sort(),
          );

          const lockQuery = secondClient
            .query(
              `SELECT id FROM ledger_accounts WHERE id = ANY($1::uuid[]) FOR UPDATE`,
              [[fixture.walletId]],
            )
            .then((result) => {
              lockQueryFinished = true;
              return result;
            });

          const outcome = await Promise.race([
            lockQuery,
            new Promise<'blocked'>((resolve) =>
              setTimeout(() => resolve('blocked'), 500),
            ),
          ]);

          // The second connection must be blocked while this transaction holds
          // the row lock; it proceeds after the transaction commits.
          expect(outcome).toBe('blocked');
          expect(lockQueryFinished).toBe(false);
        });

        await waitForCondition(() => lockQueryFinished);
        expect(lockQueryFinished).toBe(true);
      } finally {
        secondClient.release();
      }
    });

    it('creates a DRAFT journal and rejects duplicate reference / source triple', async () => {
      const db = createTestDb(pool);
      const reference = randomUUID();
      const sourceReference = randomUUID();

      const created = await db.transaction((tx) =>
        services.journalRepository.createJournalTransaction(tx, {
          id: randomUUID(),
          reference,
          transactionType: 'TRANSFER',
          status: 'DRAFT',
          currency: fixture.currencyCode,
          sourceModule: 'repo-test',
          sourceReference,
          postingPurpose: 'TEST',
          createdAt: new Date(),
        }),
      );

      expect(created).toMatchObject({
        reference,
        status: 'DRAFT',
        currency: fixture.currencyCode,
      });

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalTransaction(tx, {
            id: randomUUID(),
            reference,
            transactionType: 'TRANSFER',
            status: 'DRAFT',
            currency: fixture.currencyCode,
            sourceModule: `other-${randomUUID()}`,
            sourceReference: randomUUID(),
            postingPurpose: 'TEST',
            createdAt: new Date(),
          }),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23505' }) });

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalTransaction(tx, {
            id: randomUUID(),
            reference: randomUUID(),
            transactionType: 'TRANSFER',
            status: 'DRAFT',
            currency: fixture.currencyCode,
            sourceModule: 'repo-test',
            sourceReference,
            postingPurpose: 'TEST',
            createdAt: new Date(),
          }),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23505' }) });
    });

    it('rejects journals with an unknown currency and with postedAt while DRAFT', async () => {
      const db = createTestDb(pool);

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalTransaction(tx, {
            id: randomUUID(),
            reference: randomUUID(),
            transactionType: 'TRANSFER',
            status: 'DRAFT',
            currency: 'ZZZ',
            sourceModule: 'repo-test',
            sourceReference: randomUUID(),
            postingPurpose: 'TEST',
            createdAt: new Date(),
          }),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23503' }) });

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalTransaction(tx, {
            id: randomUUID(),
            reference: randomUUID(),
            transactionType: 'TRANSFER',
            status: 'DRAFT',
            currency: fixture.currencyCode,
            sourceModule: 'repo-test',
            sourceReference: randomUUID(),
            postingPurpose: 'TEST',
            postedAt: new Date(),
            createdAt: new Date(),
          }),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23514' }) });
    });

    it('inserts entries with sequence numbers, and enforces amount, sequence and currency FKs', async () => {
      const db = createTestDb(pool);
      const journal = await db.transaction((tx) =>
        services.journalRepository.createJournalTransaction(tx, {
          id: randomUUID(),
          reference: randomUUID(),
          transactionType: 'TRANSFER',
          status: 'DRAFT',
          currency: fixture.currencyCode,
          sourceModule: 'repo-test',
          sourceReference: randomUUID(),
          postingPurpose: 'TEST',
          createdAt: new Date(),
        }),
      );

      const entries = await db.transaction((tx) =>
        services.journalRepository.createJournalEntries(tx, [
          {
            id: randomUUID(),
            journalTransactionId: journal!.id,
            ledgerAccountId: fixture.walletId,
            entryType: 'DEBIT',
            amount: 500n,
            currency: fixture.currencyCode,
            sequenceNumber: 1,
            createdAt: new Date(),
          },
          {
            id: randomUUID(),
            journalTransactionId: journal!.id,
            ledgerAccountId: fixture.systemCashId,
            entryType: 'CREDIT',
            amount: 500n,
            currency: fixture.currencyCode,
            sequenceNumber: 2,
            createdAt: new Date(),
          },
        ]),
      );

      expect(entries).toHaveLength(2);
      expect(entries.map((entry) => entry.sequenceNumber)).toEqual([1, 2]);
      expect(entries[0].amount).toBe(500n);

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalEntries(tx, [
            {
              id: randomUUID(),
              journalTransactionId: journal!.id,
              ledgerAccountId: fixture.walletId,
              entryType: 'DEBIT',
              amount: 0n,
              currency: fixture.currencyCode,
              sequenceNumber: 3,
              createdAt: new Date(),
            },
          ]),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23514' }) });

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalEntries(tx, [
            {
              id: randomUUID(),
              journalTransactionId: journal!.id,
              ledgerAccountId: fixture.walletId,
              entryType: 'DEBIT',
              amount: 100n,
              currency: fixture.currencyCode,
              sequenceNumber: 1,
              createdAt: new Date(),
            },
          ]),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23505' }) });

      await expect(
        db.transaction((tx) =>
          services.journalRepository.createJournalEntries(tx, [
            {
              id: randomUUID(),
              journalTransactionId: journal!.id,
              ledgerAccountId: fixture.walletId,
              entryType: 'DEBIT',
              amount: 100n,
              currency: 'ZZZ',
              sequenceNumber: 4,
              createdAt: new Date(),
            },
          ]),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23503' }) });
    });

    it('marks a journal as POSTED with postedAt and returns null for a missing journal', async () => {
      const db = createTestDb(pool);
      const journal = await db.transaction((tx) =>
        services.journalRepository.createJournalTransaction(tx, {
          id: randomUUID(),
          reference: randomUUID(),
          transactionType: 'TRANSFER',
          status: 'DRAFT',
          currency: fixture.currencyCode,
          sourceModule: 'repo-test',
          sourceReference: randomUUID(),
          postingPurpose: 'TEST',
          createdAt: new Date(),
        }),
      );

      const postedAt = new Date();
      const posted = await db.transaction((tx) =>
        services.journalRepository.markJournalAsPosted(tx, journal!.id, postedAt),
      );

      expect(posted).toMatchObject({
        id: journal!.id,
        status: 'POSTED',
        postedAt,
      });

      expect(
        await db.transaction((tx) =>
          services.journalRepository.markJournalAsPosted(tx, randomUUID(), postedAt),
        ),
      ).toBeNull();
    });

    it('reads authoritative normal balances and de-duplicates chart ids', async () => {
      const db = createTestDb(pool);
      const result = await db.transaction((tx) =>
        services.journalRepository.findNormalBalancesByChartAccountIds(tx, [
          fixture.chartIds[0],
          fixture.chartIds[1],
          fixture.chartIds[0],
          randomUUID(),
        ]),
      );

      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            chartAccountId: fixture.chartIds[0],
            normalBalance: 'CREDIT',
          }),
          expect.objectContaining({
            chartAccountId: fixture.chartIds[1],
            normalBalance: 'CREDIT',
          }),
        ]),
      );
      expect(result).toHaveLength(2);
      expect(
        await db.transaction((tx) =>
          services.journalRepository.findNormalBalancesByChartAccountIds(tx, []),
        ),
      ).toEqual([]);
    });
  });

  describe('BalanceRepository', () => {
    it('creates zero-valued projection rows idempotently', async () => {
      const db = createTestDb(pool);
      const ids = [fixture.walletId, fixture.systemCashId];

      await db.transaction((tx) => services.balanceRepository.ensureBalanceRows(tx, ids));
      await db.transaction((tx) => services.balanceRepository.ensureBalanceRows(tx, ids));

      for (const id of ids) {
        const row = await readBalance(pool, id);
        expect(row).toMatchObject({
          totalDebits: 0n,
          totalCredits: 0n,
          postedBalance: 0n,
          heldAmount: 0n,
          version: 0n,
          lastEntryAt: null,
        });
      }
    });

    it('rejects a projection row for an unknown ledger account (FK)', async () => {
      const db = createTestDb(pool);

      await expect(
        db.transaction((tx) =>
          services.balanceRepository.ensureBalanceRows(tx, [randomUUID()]),
        ),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23503' }) });
    });

    it('locks projection rows in id order, converts numeric columns to bigint and tolerates missing rows', async () => {
      const db = createTestDb(pool);
      await db.transaction((tx) =>
        services.balanceRepository.ensureBalanceRows(tx, [
          fixture.walletId,
          fixture.systemCashId,
        ]),
      );
      await pool.query(
        `UPDATE ledger_account_balances SET held_amount = 75, total_credits = 500,
                posted_balance = 500, version = 3 WHERE ledger_account_id = $1`,
        [fixture.walletId],
      );

      const locked = await db.transaction((tx) =>
        services.balanceRepository.lockBalanceRows(tx, [
          fixture.systemCashId,
          fixture.walletId,
          randomUUID(),
        ]),
      );

      expect(locked.map((row) => row.ledgerAccountId)).toEqual(
        [fixture.systemCashId, fixture.walletId].sort(),
      );
      expect(locked.find((row) => row.ledgerAccountId === fixture.walletId)).toMatchObject({
        totalCredits: 500n,
        postedBalance: 500n,
        heldAmount: 75n,
        version: 3n,
      });
      expect(
        await db.transaction((tx) => services.balanceRepository.lockBalanceRows(tx, [])),
      ).toEqual([]);
    });

    it('batch-updates multiple rows via CASE without overwriting held amount', async () => {
      const db = createTestDb(pool);
      await db.transaction((tx) =>
        services.balanceRepository.ensureBalanceRows(tx, [
          fixture.walletId,
          fixture.systemCashId,
        ]),
      );
      await pool.query(
        `UPDATE ledger_account_balances SET held_amount = 42 WHERE ledger_account_id = $1`,
        [fixture.walletId],
      );
      const postedAt = new Date();

      await db.transaction((tx) =>
        services.balanceRepository.updateBalanceRows(tx, [
          {
            ledgerAccountId: fixture.walletId,
            totalDebits: 250n,
            totalCredits: 1_000n,
            postedBalance: 750n,
            version: 1n,
            lastEntryAt: postedAt,
          },
          {
            ledgerAccountId: fixture.systemCashId,
            totalDebits: 0n,
            totalCredits: 1_000n,
            postedBalance: -1_000n,
            version: 1n,
            lastEntryAt: postedAt,
          },
        ]),
      );

      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        totalDebits: 250n,
        totalCredits: 1_000n,
        postedBalance: 750n,
        heldAmount: 42n,
        version: 1n,
        lastEntryAt: postedAt,
      });
      expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({
        totalDebits: 0n,
        totalCredits: 1_000n,
        postedBalance: -1_000n,
        heldAmount: 0n,
        version: 1n,
        lastEntryAt: postedAt,
      });
    });

    it('keeps exact precision for large financial values, version and timestamps', async () => {
      const db = createTestDb(pool);
      await db.transaction((tx) =>
        services.balanceRepository.ensureBalanceRows(tx, [fixture.walletId]),
      );

      const before = await pool.query(
        `SELECT updated_at FROM ledger_account_balances WHERE ledger_account_id = $1`,
        [fixture.walletId],
      );
      const credits = 123_456_789n;
      const debits = 10n ** 30n + credits;
      const version = 9_007_199_254_740_993n;
      const postedAt = new Date('2026-01-02T03:04:05.678Z');

      await db.transaction((tx) =>
        services.balanceRepository.updateBalanceRows(tx, [
          {
            ledgerAccountId: fixture.walletId,
            totalDebits: debits,
            totalCredits: credits,
            postedBalance: -(10n ** 30n),
            version,
            lastEntryAt: postedAt,
          },
        ]),
      );

      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        totalDebits: debits,
        totalCredits: credits,
        postedBalance: -(10n ** 30n),
        heldAmount: 0n,
        version,
        lastEntryAt: postedAt,
      });
      const after = await pool.query(
        `SELECT updated_at FROM ledger_account_balances WHERE ledger_account_id = $1`,
        [fixture.walletId],
      );
      expect(after.rows[0].updated_at.getTime()).toBeGreaterThanOrEqual(
        before.rows[0].updated_at.getTime(),
      );
    });

    it('throws BalanceProjectionMissingException when a targeted row does not exist', async () => {
      const db = createTestDb(pool);
      const missingId = randomUUID();

      const operation = db.transaction((tx) =>
        services.balanceRepository.updateBalanceRows(tx, [
          {
            ledgerAccountId: missingId,
            totalDebits: 1n,
            totalCredits: 0n,
            postedBalance: 1n,
            version: 1n,
            lastEntryAt: new Date(),
          },
        ]),
      );

      try {
        await operation;
        throw new Error('Expected BalanceProjectionMissingException');
      } catch (error: unknown) {
        const cause = (error as { cause?: unknown })?.cause ?? error;
        expect(cause).toBeInstanceOf(BalanceProjectionMissingException);
      }
    });

    it('enforces the posted-balance trigger and system held-amount trigger', async () => {
      const db = createTestDb(pool);
      await db.transaction((tx) =>
        services.balanceRepository.ensureBalanceRows(tx, [
          fixture.walletId,
          fixture.systemCashId,
        ]),
      );

      await expectSqlState(
        pool.query(
          `UPDATE ledger_account_balances SET total_credits = 10, posted_balance = 11
           WHERE ledger_account_id = $1`,
          [fixture.walletId],
        ),
        '23514',
      );

      await expectSqlState(
        pool.query(
          `UPDATE ledger_account_balances SET held_amount = 5
           WHERE ledger_account_id = $1`,
          [fixture.systemCashId],
        ),
        '23514',
      );
    });
  });
});
