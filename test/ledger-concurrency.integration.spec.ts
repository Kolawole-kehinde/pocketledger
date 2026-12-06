import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createLedgerFixture,
  createServices,
  createTestDb,
  createTestPool,
  posting,
  readBalance,
  TEST_DATABASE_URL,
  type LedgerFixture,
} from './ledger-test-support.js';

function responseCode(error: unknown): string | undefined {
  const withResponse = error as { getResponse?: () => { code?: string } };
  return typeof withResponse?.getResponse === 'function'
    ? withResponse.getResponse().code
    : (error as { cause?: { code?: string }; code?: string })?.cause?.code;
}

function sqlState(error: unknown): string | undefined {
  const wrapped = error as { cause?: { code?: string }; code?: string };
  return wrapped.cause?.code ?? wrapped.code;
}

describe.skipIf(!TEST_DATABASE_URL)('Journal/balance concurrency with real PostgreSQL transactions', () => {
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

  it('serialises concurrent postings to the same account and keeps totals and versions correct', async () => {
    const results = await Promise.all([
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 400n },
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 400n },
          ],
        }),
      ),
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 400n },
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 400n },
          ],
        }),
      ),
    ]);

    expect(results.map((journal) => journal.status)).toEqual(['POSTED', 'POSTED']);
    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 800n,
      postedBalance: 800n,
      version: 2n,
    });
    expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({
      totalDebits: 800n,
      postedBalance: 800n,
      version: 2n,
    });
  });

  it('allows concurrent postings to disjoint accounts to complete independently', async () => {
    const started = Date.now();
    const results = await Promise.all([
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 100n },
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 100n },
          ],
        }),
      ),
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.savingsId, direction: 'DEBIT', amount: 100n },
            { ledgerAccountId: fixture.systemRevenueId, direction: 'CREDIT', amount: 100n },
          ],
        }),
      ),
    ]);

    expect(results.every((journal) => journal.status === 'POSTED')).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await readBalance(pool, fixture.walletId)).toMatchObject({ version: 1n });
    expect(await readBalance(pool, fixture.savingsId)).toMatchObject({
      postedBalance: -100n,
      version: 1n,
    });
  });

  it('allows only one of two concurrent spends that together exceed available balance', async () => {
    await pool.query(
      `INSERT INTO ledger_account_balances (ledger_account_id, total_credits, posted_balance)
       VALUES ($1, 1000, 1000)`,
      [fixture.walletId],
    );

    const results = await Promise.allSettled([
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 700n },
            { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 700n },
          ],
        }),
      ),
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 700n },
            { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 700n },
          ],
        }),
      ),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0].status === 'rejected') {
      expect(responseCode(rejected[0].reason)).toBe('INSUFFICIENT_AVAILABLE_BALANCE');
    }

    const wallet = await readBalance(pool, fixture.walletId);
    expect(wallet).toMatchObject({
      totalDebits: 700n,
      totalCredits: 1_000n,
      postedBalance: 300n,
      version: 1n,
    });
    // The failed posting must not leave a system balance row behind.
    expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({
      version: 1n,
      totalCredits: 700n,
    });
  });

  it('handles a projection-row creation race without losing updates', async () => {
    const results = await Promise.all([
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 300n },
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 300n },
          ],
        }),
      ),
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 500n },
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 500n },
          ],
        }),
      ),
    ]);

    expect(results.every((journal) => journal.status === 'POSTED')).toBe(true);
    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 800n,
      postedBalance: 800n,
      version: 2n,
    });
  });

  it('avoids deadlock when two postings list the same accounts in opposite order', async () => {
    await pool.query(
      `INSERT INTO ledger_account_balances (ledger_account_id, total_credits, posted_balance)
       VALUES ($1, 500, 500)`,
      [fixture.walletId],
    );

    const results = await Promise.allSettled([
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 300n },
            { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 300n },
          ],
        }),
      ),
      services.journalService.createPostingJournal(
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 200n },
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 200n },
          ],
        }),
      ),
    ]);

    for (const result of results) {
      expect(result.status, JSON.stringify(result)).toBe('fulfilled');
      if (result.status === 'fulfilled') {
        expect(sqlState(result.value)).toBeUndefined();
      }
    }

    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 300n,
      totalCredits: 700n,
      postedBalance: 400n,
      version: 2n,
    });
  });

  it('waits for an external row lock on the projection before updating it', async () => {
    await pool.query(
      `INSERT INTO ledger_account_balances (ledger_account_id, total_credits, posted_balance)
       VALUES ($1, 100, 100)`,
      [fixture.walletId],
    );
    const blocker = await pool.connect();
    let finished = false;

    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT 1 FROM ledger_account_balances WHERE ledger_account_id = $1 FOR UPDATE`,
        [fixture.walletId],
      );

      const postingPromise = services.journalService
        .createPostingJournal(
          posting(fixture, {
            entries: [
              { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 50n },
              { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 50n },
            ],
          }),
        )
        .then((journal) => {
          finished = true;
          return journal;
        });

      const beforeRelease = await Promise.race([
        postingPromise,
        new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 500)),
      ]);
      expect(beforeRelease).toBe('waiting');
      expect(finished).toBe(false);

      await blocker.query('COMMIT');
      const journal = await postingPromise;
      expect(journal.status).toBe('POSTED');
      expect(await readBalance(pool, fixture.walletId)).toMatchObject({
        postedBalance: 50n,
        version: 1n,
      });
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });
});
