import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

function sqlState(error: unknown): string | undefined {
  const wrapped = error as { cause?: { code?: string }; code?: string };
  return wrapped.cause?.code ?? wrapped.code;
}

async function expectRejectedWith(
  operation: Promise<unknown>,
  predicate: (error: unknown) => boolean,
): Promise<void> {
  try {
    await operation;
    throw new Error('Expected operation to be rejected');
  } catch (error) {
    if (!predicate(error)) throw error;
  }
}

describe.skipIf(!TEST_DATABASE_URL)('Journal/balance transaction atomicity (real PostgreSQL)', () => {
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

  it('rolls back journal and entries when balance validation fails after journal creation', async () => {
    await pool.query(
      `INSERT INTO ledger_account_balances (ledger_account_id, total_credits, posted_balance, held_amount)
       VALUES ($1, 1000, 1000, 300)`,
      [fixture.walletId],
    );
    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 701n },
        { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 701n },
      ],
    });

    await expect(
      services.journalService.createPostingJournal(input),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'INSUFFICIENT_AVAILABLE_BALANCE' }),
    });

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 1_000n,
      postedBalance: 1_000n,
      heldAmount: 300n,
      version: 0n,
    });
    expect(await readBalance(pool, fixture.systemCashId)).toBeUndefined();
  });

  it('rolls back balance updates when the journal transition to POSTED fails', async () => {
    const original = services.journalRepository.markJournalAsPosted.bind(
      services.journalRepository,
    );
    services.journalRepository.markJournalAsPosted = (async () => {
      throw new Error('injected journal post failure after balance update');
    }) as typeof original;

    const input = posting(fixture);
    try {
      await expect(
        services.journalService.createPostingJournal(input),
      ).rejects.toThrow('injected journal post failure after balance update');
    } finally {
      services.journalRepository.markJournalAsPosted = original;
    }

    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
    expect(await readBalance(pool, fixture.systemCashId)).toBeUndefined();
    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
  });

  it('rolls back when the account lock fails', async () => {
    const original = services.journalRepository.lockLedgerAccountsByIds.bind(
      services.journalRepository,
    );
    services.journalRepository.lockLedgerAccountsByIds = (async () => {
      throw new Error('injected account lock failure');
    }) as typeof original;

    const input = posting(fixture);
    try {
      await expect(
        services.journalService.createPostingJournal(input),
      ).rejects.toThrow('injected account lock failure');
    } finally {
      services.journalRepository.lockLedgerAccountsByIds = original;
    }

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('rolls back projection row creation when the projection lock fails', async () => {
    const original = services.balanceRepository.lockBalanceRows.bind(
      services.balanceRepository,
    );
    services.balanceRepository.lockBalanceRows = (async () => {
      throw new Error('injected projection lock failure');
    }) as typeof original;

    const input = posting(fixture);
    try {
      await expect(
        services.journalService.createPostingJournal(input),
      ).rejects.toThrow('injected projection lock failure');
    } finally {
      services.balanceRepository.lockBalanceRows = original;
    }

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('detects a missing projection row and rolls back all changes', async () => {
    const original = services.balanceRepository.ensureBalanceRows.bind(
      services.balanceRepository,
    );
    services.balanceRepository.ensureBalanceRows = (async () => {}) as typeof original;

    const input = posting(fixture);
    try {
      await expect(
        services.journalService.createPostingJournal(input),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'BALANCE_PROJECTION_MISSING' }),
      });
    } finally {
      services.balanceRepository.ensureBalanceRows = original;
    }

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('rolls back journal creation when validation fails after entries are prepared', async () => {
    const original =
      services.journalRepository.findNormalBalancesByChartAccountIds.bind(
        services.journalRepository,
      );
    services.journalRepository.findNormalBalancesByChartAccountIds = (async () => []) as typeof original;

    const input = posting(fixture);
    try {
      await expect(
        services.journalService.createPostingJournal(input),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'CHART_ACCOUNT_NORMAL_BALANCE_MISSING' }),
      });
    } finally {
      services.journalRepository.findNormalBalancesByChartAccountIds = original;
    }

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('rolls back balance updates when a duplicate posting is rejected', async () => {
    const input = posting(fixture);
    await services.journalService.createPostingJournal(input);
    const before = await readBalance(pool, fixture.walletId);

    await expect(
      services.journalService.createPostingJournal(input),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'DUPLICATE_JOURNAL_POSTING' }),
    });

    expect(await readBalance(pool, fixture.walletId)).toEqual(before);
    const persisted = await readJournalAndEntries(pool, input.sourceReference);
    expect(persisted.entries).toHaveLength(2);
    expect(
      (
        await pool.query(
          `SELECT count(*)::int AS count FROM journal_transactions WHERE currency = $1`,
          [fixture.currencyCode],
        )
      ).rows[0].count,
    ).toBe(1);
  });

  it('rolls back when a database trigger rejects an inconsistent projection update', async () => {
    const original = services.balanceRepository.updateBalanceRows.bind(
      services.balanceRepository,
    );
    services.balanceRepository.updateBalanceRows = (async (tx, updates) =>
      original(
        tx,
        updates.map((update) =>
          update.ledgerAccountId === fixture.walletId
            ? { ...update, postedBalance: update.postedBalance + 1n }
            : update,
        ),
      )) as typeof original;

    const input = posting(fixture);
    try {
      await expectRejectedWith(
        services.journalService.createPostingJournal(input),
        (error: unknown) => sqlState(error) === '23514',
      );
    } finally {
      services.balanceRepository.updateBalanceRows = original;
    }

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });
});
