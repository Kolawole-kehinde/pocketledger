import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CreateJournalPostingInput } from '../src/modules/ledger/types/journal.types.js';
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

function errorCodes(error: unknown): string[] {
  const withResponse = error as {
    getResponse?: () => { message?: unknown; code?: string };
  };
  const payload = typeof withResponse?.getResponse === 'function'
    ? withResponse.getResponse()
    : undefined;

  if (Array.isArray(payload?.message)) {
    return payload.message.map((item) => (item as { code?: string }).code ?? '');
  }
  if (typeof payload?.code === 'string') return [payload.code];
  const wrapped = error as { cause?: { code?: string }; code?: string };
  return [wrapped.cause?.code ?? wrapped.code ?? ''];
}

async function expectRejectedWith(
  operation: Promise<unknown>,
  predicate: (error: unknown) => boolean,
  label = 'operation',
): Promise<void> {
  try {
    await operation;
    throw new Error(`Expected ${label} to be rejected`);
  } catch (error) {
    if (!predicate(error)) throw error;
  }
}

describe.skipIf(!TEST_DATABASE_URL)('Journal posting integration (real PostgreSQL)', () => {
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

  it('posts a balanced journal and persists header, entries and balance projections atomically', async () => {
    const input = posting(fixture);
    const journal = await services.journalService.createPostingJournal(input);

    expect(journal).toMatchObject({
      status: 'POSTED',
      currency: fixture.currencyCode,
      sourceModule: input.sourceModule,
      sourceReference: input.sourceReference,
    });
    expect(journal.postedAt).toBeInstanceOf(Date);

    const persisted = await readJournalAndEntries(pool, input.sourceReference);
    expect(persisted.journal).toMatchObject({ status: 'POSTED' });
    expect(persisted.entries).toHaveLength(2);
    expect(persisted.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ledger_account_id: fixture.systemCashId,
          entry_type: 'DEBIT',
          amount: '1000',
          currency: fixture.currencyCode,
          sequence_number: 1,
        }),
        expect.objectContaining({
          ledger_account_id: fixture.walletId,
          entry_type: 'CREDIT',
          amount: '1000',
          currency: fixture.currencyCode,
          sequence_number: 2,
        }),
      ]),
    );

    const cash = await readBalance(pool, fixture.systemCashId);
    const wallet = await readBalance(pool, fixture.walletId);

    expect(cash).toMatchObject({
      totalDebits: 1_000n,
      totalCredits: 0n,
      postedBalance: 1_000n,
      heldAmount: 0n,
      version: 1n,
    });
    expect(wallet).toMatchObject({
      totalDebits: 0n,
      totalCredits: 1_000n,
      postedBalance: 1_000n,
      heldAmount: 0n,
      version: 1n,
    });
    expect(wallet!.lastEntryAt).toBeInstanceOf(Date);
    expect(cash!.lastEntryAt).toEqual(journal.postedAt);
  });

  it('aggregates repeated entries for the same account before updating its projection', async () => {
    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 400n },
        { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 300n },
        { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 200n },
        { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 100n },
      ],
    });

    await services.journalService.createPostingJournal(input);

    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 500n,
      postedBalance: 500n,
      version: 1n,
    });
    expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({
      totalDebits: 500n,
      totalCredits: 0n,
      postedBalance: 500n,
      version: 1n,
    });
    const persisted = await readJournalAndEntries(pool, input.sourceReference);
    expect(persisted.entries).toHaveLength(4);
  });

  it('rejects a single-entry journal before any journal or balance row is written', async () => {
    const input = posting(fixture, {
      entries: [{ ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 1_000n }],
    });

    await expectRejectedWith(
      services.journalService.createPostingJournal(input),
      (error: unknown) => {
        const codes = errorCodes(error);
        return codes.includes('INSUFFICIENT_ENTRIES') && codes.includes('MISSING_CREDIT_ENTRY');
      },
      'single-entry journal',
    );

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('rejects journals with missing debit/credit, invalid amounts or unbalanced totals', async () => {
    const cases: Array<[string, CreateJournalPostingInput, string]> = [
      [
        'missing debit',
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'CREDIT', amount: 100n },
            { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 100n },
          ],
        }),
        'MISSING_DEBIT_ENTRY',
      ],
      [
        'missing credit',
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 100n },
            { ledgerAccountId: fixture.systemCashId, direction: 'DEBIT', amount: 100n },
          ],
        }),
        'MISSING_CREDIT_ENTRY',
      ],
      [
        'zero amount',
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 0n },
            { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 0n },
          ],
        }),
        'INVALID_ENTRY_AMOUNT',
      ],
      [
        'unbalanced',
        posting(fixture, {
          entries: [
            { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 1_000n },
            { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 900n },
          ],
        }),
        'JOURNAL_NOT_BALANCED',
      ],
    ];

    for (const [name, input, code] of cases) {
      await expectRejectedWith(
        services.journalService.createPostingJournal(input),
        (error: unknown) => errorCodes(error).includes(code),
        name,
      );

      expect(await readJournalAndEntries(pool, input.sourceReference), name).toEqual({
        journal: undefined,
        entries: [],
      });
    }
  });

  it('rejects mixed currencies across entries', async () => {
    const otherFixture = await createLedgerFixture(pool);
    try {
      const input = posting(fixture, {
        entries: [
          { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 1_000n },
          { ledgerAccountId: otherFixture.systemCashId, direction: 'CREDIT', amount: 1_000n },
        ],
      });

      await expectRejectedWith(
        services.journalService.createPostingJournal(input),
        (error: unknown) => errorCodes(error).includes('MIXED_CURRENCIES'),
        'mixed currencies',
      );

      expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
        journal: undefined,
        entries: [],
      });
    } finally {
      await otherFixture.cleanup();
    }
  });

  it('rejects unknown ledger accounts before starting a transaction', async () => {
    const unknownId = '00000000-0000-4000-8000-000000000001';
    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 1_000n },
        { ledgerAccountId: unknownId, direction: 'CREDIT', amount: 1_000n },
      ],
    });

    await expect(
      services.journalService.createPostingJournal(input),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ missingAccountIds: [unknownId] }),
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('enforces account status: frozen debit and closed accounts are rejected, frozen credit is allowed', async () => {
    await pool.query(`UPDATE ledger_accounts SET status = 'FROZEN' WHERE id = $1`, [fixture.walletId]);

    const frozenDebit = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.walletId, direction: 'DEBIT', amount: 1_000n },
        { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 1_000n },
      ],
    });
    await expect(
      services.journalService.createPostingJournal(frozenDebit),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'ACCOUNT_FROZEN',
        ledgerAccountId: fixture.walletId,
        operation: 'DEBIT',
      }),
    });
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();

    // Seed an existing wallet balance so the credit does not violate the
    // separate spendable-wallet available-balance policy.
    await pool.query(
      `INSERT INTO ledger_account_balances (ledger_account_id, total_credits, posted_balance)
       VALUES ($1, 2000, 2000)`,
      [fixture.walletId],
    );

    const frozenCredit = posting(fixture);
    const posted = await services.journalService.createPostingJournal(frozenCredit);
    expect(posted.status).toBe('POSTED');
    expect(await readBalance(pool, fixture.walletId)).toMatchObject({
      totalDebits: 0n,
      totalCredits: 3_000n,
      postedBalance: 3_000n,
      version: 1n,
    });

    await pool.query(`UPDATE ledger_accounts SET status = 'CLOSED' WHERE id = $1`, [fixture.systemCashId]);
    const closedAccountPosting = posting(fixture);
    await expect(
      services.journalService.createPostingJournal(closedAccountPosting),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'ACCOUNT_CLOSED',
        ledgerAccountId: fixture.systemCashId,
      }),
    });
    expect((await readJournalAndEntries(pool, closedAccountPosting.sourceReference)).journal).toBeUndefined();
  });

  it('prevents duplicate posting via the source-operation unique constraint and leaves no extra state', async () => {
    const input = posting(fixture);
    await services.journalService.createPostingJournal(input);

    await expectRejectedWith(
      services.journalService.createPostingJournal(input),
      (error: unknown) => errorCodes(error).includes('DUPLICATE_JOURNAL_POSTING'),
      'duplicate posting',
    );

    const persisted = await readJournalAndEntries(pool, input.sourceReference);
    expect(persisted.entries).toHaveLength(2);
    expect(await readBalance(pool, fixture.walletId)).toMatchObject({ version: 1n, totalCredits: 1_000n });
  });

  it('respects the cash system definition when allow_negative_balance is false', async () => {
    // The fixtures index definitions as [cash, revenue]. The previous
    // investigation changed index 1 (revenue) while posting to the cash
    // account, so it never exercised the configured cash policy.
    await pool.query(
      `UPDATE "system-account-definitions" SET allow_negative_balance = false WHERE id = $1`,
      [fixture.systemDefinitionIds[0]],
    );

    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.savingsId, direction: 'DEBIT', amount: 1_000n },
        { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 1_000n },
      ],
    });

    await expect(
      services.journalService.createPostingJournal(input),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'NEGATIVE_BALANCE_NOT_ALLOWED',
        ledgerAccountId: fixture.systemCashId,
      }),
    });

    expect(await readJournalAndEntries(pool, input.sourceReference)).toEqual({
      journal: undefined,
      entries: [],
    });
    expect(await readBalance(pool, fixture.systemCashId)).toBeUndefined();
    expect(await readBalance(pool, fixture.walletId)).toBeUndefined();
  });

  it('allows a system account to go negative when its definition permits it', async () => {
    const input = posting(fixture, {
      entries: [
        { ledgerAccountId: fixture.savingsId, direction: 'DEBIT', amount: 1_000n },
        { ledgerAccountId: fixture.systemCashId, direction: 'CREDIT', amount: 1_000n },
      ],
    });
    const journal = await services.journalService.createPostingJournal(input);

    expect(journal.status).toBe('POSTED');
    expect(await readBalance(pool, fixture.systemCashId)).toMatchObject({
      postedBalance: -1_000n,
      totalCredits: 1_000n,
    });
  });
});
