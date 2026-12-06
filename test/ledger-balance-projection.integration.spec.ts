import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvalidBalanceMovementException } from '../src/modules/ledger/errors/balance.errors.js';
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

describe.skipIf(!TEST_DATABASE_URL)('Balance projection integration (real PostgreSQL)', () => {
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

  it('applies net deltas using each account normal balance and accumulates totals', async () => {
    const first = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 800n },
        { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 800n },
      ],
    });
    const second = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 200n },
        { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 200n },
      ],
    });

    await services.journalService.createPostingJournal(first);
    const secondJournal = await services.journalService.createPostingJournal(second);

    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 1_000n,
      postedBalance: 1_000n,
      version: 2n,
      heldAmount: 0n,
    });
    expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({
      totalDebits: 1_000n,
      totalCredits: 0n,
      postedBalance: 1_000n,
      version: 2n,
    });
    expect((await readBalance(pool, fixture.systemCashId))!.lastEntryAt).toEqual(secondJournal.postedAt);
  });

  it('allows a credit-normal ledger account to become negative when debited', async () => {
    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.savingsId, direction: 'DEBIT', amount: 500n },
        { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 500n },
      ],
    });

    const journal = await services.journalService.createPostingJournal(input);

    expect(journal.status).toBe('POSTED');
    expect(await readBalance(pool, fixture.savingsId)).toMatchObject({
      totalDebits: 500n,
      totalCredits: 0n,
      postedBalance: -500n,
      version: 1n,
    });
  });

  it('preserves held amount and computes available balance from posted minus held', async () => {
    await pool.query(
      `INSERT INTO ledger_account_balances (ledger_account_id, total_credits, posted_balance, held_amount)
       VALUES ($1, 1000, 1000, 300)`,
      [fixture.walletId],
    );

    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 200n },
        { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 200n },
      ],
    });
    await services.journalService.createPostingJournal(input);

    const wallet = await readBalance(pool, fixture.walletId);
    expect(wallet).toMatchObject({
      totalDebits: 200n,
      totalCredits: 1_000n,
      postedBalance: 800n,
      heldAmount: 300n,
      version: 1n,
    });
    // available = 800 - 300 = 500 (not stored; enforced by the policy)
  });

  it('rejects a spend that would make available balance negative and leaves prior state unchanged', async () => {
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

    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 1_000n,
      postedBalance: 1_000n,
      heldAmount: 300n,
      version: 0n,
    });
    expect(await readBalance(pool, fixture.systemCashId)).toBeUndefined();
  });

  it('rejects empty movements, non-positive amounts and invalid directions in BalanceService', async () => {
    const db = createTestDb(pool);
    const context = [
      {
        id: fixture.walletId,
        ownerType: 'CUSTOMER' as const,
        accountPurpose: 'SPENDABLE_WALLET' as const,
        normalBalance: 'CREDIT' as const,
      },
    ];

    await expect(
      db.transaction((tx) =>
        services.balanceService.applyJournalMovements(tx, [], context, new Date()),
      ),
    ).rejects.toBeInstanceOf(InvalidBalanceMovementException);

    await expect(
      db.transaction((tx) =>
        services.balanceService.applyJournalMovements(
          tx,
          [{ ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 0n }],
          context,
          new Date(),
        ),
      ),
    ).rejects.toBeInstanceOf(InvalidBalanceMovementException);

    await expect(
      db.transaction((tx) =>
        services.balanceService.applyJournalMovements(
          tx,
          [{ ledgerAccountId: fixture.walletId, direction: 'SIDEWAYS' as 'DEBIT', amount: 10n }],
          context,
          new Date(),
        ),
      ),
    ).rejects.toBeInstanceOf(InvalidBalanceMovementException);

    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('does not allow a system balance row to hold funds', async () => {
    // The balance service never writes held_amount for system accounts, and
    // the database trigger independently rejects non-zero held funds.
    await expect(
      pool.query(
        `INSERT INTO ledger_account_balances (ledger_account_id, held_amount)
         VALUES ($1, 1)`,
        [fixture.systemCashId],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const input = posting(fixture);
    await services.journalService.createPostingJournal(input);
    expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({ heldAmount: 0n });
  });

  it('reports a missing balance account context', async () => {
    const db = createTestDb(pool);
    const unknownId = '00000000-0000-4000-8000-000000000002';

    let payload: Record<string, unknown> | undefined;
    try {
      await db.transaction((tx) =>
        services.balanceService.applyJournalMovements(
          tx,
          [{ ledgerAccountId: unknownId, direction: 'DEBIT', amount: 10n }],
          [],
          new Date(),
        ),
      );
      throw new Error('Expected BalanceAccountContextMissingException');
    } catch (error: unknown) {
      const getResponse = (error as { getResponse?: () => Record<string, unknown> }).getResponse;
      payload = getResponse?.call(error);
      expect(payload).toMatchObject({
        code: 'BALANCE_ACCOUNT_CONTEXT_MISSING',
        ledgerAccountId: unknownId,
      });
    }

    expect(payload).toHaveProperty('message');
  });

  it('reports missing account context when authoritative normal balance is unavailable', async () => {
    const original = services.journalRepository.findNormalBalancesByChartAccountIds.bind(
      services.journalRepository,
    );
    services.journalRepository.findNormalBalancesByChartAccountIds = (async () => []) as typeof original;
    try {
      const input = posting(fixture);
      await expect(
        services.journalService.createPostingJournal(input),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'CHART_ACCOUNT_NORMAL_BALANCE_MISSING' }),
      });
      expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
    } finally {
      services.journalRepository.findNormalBalancesByChartAccountIds = original;
    }
  });
});
