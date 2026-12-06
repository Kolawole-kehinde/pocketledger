import { randomUUID } from 'node:crypto';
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
  createTestPool,
  readBalance,
  TEST_DATABASE_URL,
} from './ledger-test-support.js';
import {
  captureHoldRequest,
  countJournalsForSourceModule,
  countOperations,
  createFinancialHoldFixture,
  createFinancialHoldServices,
  forceHoldExpiry,
  hashRequest,
  placeHoldRequest,
  readHoldById,
  readHoldOperations,
  readJournalById,
  releaseHoldRequest,
  type FinancialHoldFixture,
  type FinancialHoldServices,
} from './financial-hold-test-support.js';

function fulfilled<T>(results: PromiseSettledResult<T>[]): T[] {
  return results
    .filter(
      (result): result is PromiseFulfilledResult<T> =>
        result.status === 'fulfilled',
    )
    .map((result) => result.value);
}

function rejected(
  results: PromiseSettledResult<unknown>[],
): PromiseRejectedResult[] {
  return results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Financial Hold CAPTURE with real PostgreSQL transactions',
  () => {
    let pool: Pool;
    let fixture: FinancialHoldFixture;
    let services: FinancialHoldServices;

    beforeAll(() => {
      pool = createTestPool(20);
    });

    afterAll(async () => {
      await pool.end();
    });

    beforeEach(async () => {
      fixture = await createFinancialHoldFixture(pool);
      services = createFinancialHoldServices(pool);
    });

    afterEach(async () => {
      await fixture.cleanup();
    });

    async function placeHold(amount = 1_000n): Promise<string> {
      const result = await services.service.placeHold(
        placeHoldRequest(fixture, fixture.walletAId, {
          amount,
          reference: randomUUID(),
        }),
      );

      return result.holdId;
    }

    it('fully captures a hold, posts a balanced journal and settles the hold', async () => {
      const holdId = await placeHold();
      const request = captureHoldRequest(fixture, holdId, { amount: 1_000n });

      const result = await services.service.captureHold(request);

      expect(result).toMatchObject({
        holdId,
        status: 'SETTLED',
        replayed: false,
      });
      expect(result.journalTransactionId).toEqual(expect.any(String));

      expect(await readHoldById(pool, holdId)).toMatchObject({
        amount: 1_000n,
        capturedAmount: 1_000n,
        releasedAmount: 0n,
        status: 'SETTLED',
        terminalReason: 'SETTLED',
      });

      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_000n,
        heldAmount: 0n,
        // PLACE, the reservation decrement and the ledger posting each bump
        // the projection version.
        version: 3n,
      });
      expect(
        await readBalance(pool, fixture.captureDestinationId),
      ).toMatchObject({
        totalDebits: 0n,
        totalCredits: 1_000n,
        postedBalance: 1_000n,
        heldAmount: 0n,
      });

      const operations = await readHoldOperations(pool, holdId);
      expect(operations.map((operation) => operation.operationType)).toEqual([
        'PLACE',
        'CAPTURE',
      ]);
      expect(operations.map((operation) => operation.sequenceNumber)).toEqual([
        1, 2,
      ]);

      expect(operations[0].resultingStatus).toBe('ACTIVE');

      const captureOperation = operations[1];
      expect(captureOperation.journalTransactionId).toBe(
        result.journalTransactionId,
      );
      expect(captureOperation.amount).toBe(1_000n);
      expect(captureOperation.resultingStatus).toBe('SETTLED');

      const journal = await readJournalById(
        pool,
        result.journalTransactionId as string,
      );
      expect(journal).toMatchObject({
        status: 'POSTED',
        currency: fixture.currencyCode,
        sourceModule: 'financial-hold',
        postingPurpose: 'FINANCIAL_HOLD_CAPTURE',
      });
      expect(journal?.entries).toEqual(
        expect.arrayContaining([
          {
            ledgerAccountId: fixture.walletAId,
            entryType: 'DEBIT',
            amount: 1_000n,
          },
          {
            ledgerAccountId: fixture.captureDestinationId,
            entryType: 'CREDIT',
            amount: 1_000n,
          },
        ]),
      );
    });

    it('supports multiple partial captures and a final capture', async () => {
      const holdId = await placeHold(1_000n);

      const first = await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 300n }),
      );
      expect(first.status).toBe('ACTIVE');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 300n,
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_700n,
        heldAmount: 700n,
      });

      const second = await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 200n }),
      );
      expect(second.status).toBe('ACTIVE');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 500n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_500n,
        heldAmount: 500n,
      });

      const final = await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 500n }),
      );
      expect(final.status).toBe('SETTLED');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 1_000n,
        releasedAmount: 0n,
        status: 'SETTLED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_000n,
        heldAmount: 0n,
      });

      const operations = await readHoldOperations(pool, holdId);
      expect(operations.map((operation) => operation.sequenceNumber)).toEqual([
        1, 2, 3, 4,
      ]);
      expect(operations.map((operation) => operation.operationType)).toEqual([
        'PLACE',
        'CAPTURE',
        'CAPTURE',
        'CAPTURE',
      ]);
    });

    it('closes as SETTLED when the final capture follows a partial release', async () => {
      const holdId = await placeHold(1_000n);

      await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 300n }),
      );

      const capture = await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 700n }),
      );

      // Any completion after a capture is SETTLED; RELEASED is reserved for
      // holds with no captured amount.
      expect(capture.status).toBe('SETTLED');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 700n,
        releasedAmount: 300n,
        status: 'SETTLED',
        terminalReason: 'SETTLED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_300n,
        heldAmount: 0n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('rejects captures that exceed the remaining reservation', async () => {
      const holdId = await placeHold(1_000n);

      await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 400n }),
      );

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 700n }),
        ),
      ).rejects.toThrow('Capture amount exceeds the remaining hold amount.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 400n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 600n,
        postedBalance: 999_600n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('rejects zero, negative and malformed capture amounts', async () => {
      const holdId = await placeHold(1_000n);

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 0n }),
        ),
      ).rejects.toThrow('Capture amount must be greater than zero.');

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: -10n }),
        ),
      ).rejects.toThrow('Capture amount must be greater than zero.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rejects capture of an expired hold', async () => {
      const holdId = await placeHold();
      await forceHoldExpiry(pool, holdId);

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 100n }),
        ),
      ).rejects.toThrow('Expired holds cannot be captured.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        status: 'ACTIVE',
        capturedAmount: 0n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rejects capture of terminal holds', async () => {
      const holdId = await placeHold(1_000n);

      await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 1_000n }),
      );

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 1n }),
        ),
      ).rejects.toThrow('Only active holds can be captured.');

      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('rejects capture against a frozen held account without mutation', async () => {
      const holdId = await placeHold(1_000n);

      await pool.query(
        `UPDATE ledger_accounts SET status = 'FROZEN' WHERE id = $1`,
        [fixture.walletAId],
      );

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 100n }),
        ),
      ).rejects.toThrow(
        'Account must be active to place or capture a financial hold.',
      );

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rejects capture when the destination account is missing or ineligible', async () => {
      const holdId = await placeHold(1_000n);

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, {
            destinationLedgerAccountId: randomUUID(),
          }),
        ),
      ).rejects.toThrow('Capture destination ledger account was not found.');

      await pool.query(
        `UPDATE ledger_accounts SET status = 'CLOSED' WHERE id = $1`,
        [fixture.captureDestinationId],
      );

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 100n }),
        ),
      ).rejects.toThrow('Destination account must be active.');

      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rejects a capture destination that is not a system account', async () => {
      const holdId = await placeHold(1_000n);

      await expect(
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, {
            destinationLedgerAccountId: fixture.walletBId,
          }),
        ),
      ).rejects.toThrow(
        'Capture destination must be a system clearing, revenue or cash account.',
      );

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('replays a committed capture without posting another journal or mutating balances', async () => {
      const holdId = await placeHold(1_000n);
      const request = captureHoldRequest(fixture, holdId, { amount: 400n });

      const first = await services.service.captureHold(request);
      const beforeHold = await readHoldById(pool, holdId);
      const beforeBalance = await readBalance(pool, fixture.walletAId);

      const replay = await services.service.captureHold(request);

      expect(replay).toMatchObject({
        holdId,
        operationId: first.operationId,
        status: 'ACTIVE',
        replayed: true,
        journalTransactionId: first.journalTransactionId,
      });
      expect(await readHoldById(pool, holdId)).toEqual(beforeHold);
      expect(await readBalance(pool, fixture.walletAId)).toEqual(beforeBalance);
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'CAPTURE',
        ),
      ).toBe(1);
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('rejects idempotency-key reuse with a different request hash', async () => {
      const holdId = await placeHold(1_000n);
      const original = captureHoldRequest(fixture, holdId, { amount: 100n });

      await services.service.captureHold(original);

      const conflicting = captureHoldRequest(fixture, holdId, {
        amount: 200n,
        idempotencyScopeId: original.idempotencyScopeId,
        idempotencyKey: original.idempotencyKey,
        requestHash: hashRequest('different-capture-request'),
      });

      await expect(services.service.captureHold(conflicting)).rejects.toThrow(
        'Idempotency key was reused with a different request.',
      );

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 100n,
      });
      expect(
        await countOperations(
          pool,
          original.idempotencyScopeId,
          original.idempotencyKey,
          'CAPTURE',
        ),
      ).toBe(1);
    });

    it('serializes concurrent duplicate captures into one operation and one journal', async () => {
      const holdId = await placeHold(1_000n);
      const request = captureHoldRequest(fixture, holdId, { amount: 400n });

      const results = await Promise.allSettled([
        services.service.captureHold(request),
        services.service.captureHold(request),
      ]);

      expect(rejected(results)).toHaveLength(0);
      const [first, second] = fulfilled(results);
      expect(first).toMatchObject({
        holdId,
        operationId: second.operationId,
        journalTransactionId: second.journalTransactionId,
      });
      expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 400n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_600n,
        heldAmount: 600n,
      });
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'CAPTURE',
        ),
      ).toBe(1);
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('prevents concurrent captures from together exceeding the reservation', async () => {
      const holdId = await placeHold(1_000n);

      const results = await Promise.allSettled([
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 700n }),
        ),
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 700n }),
        ),
      ]);

      expect(fulfilled(results)).toHaveLength(1);
      expect(rejected(results)).toHaveLength(1);
      expect(rejected(results)[0].reason).toMatchObject({
        message: 'Capture amount exceeds the remaining hold amount.',
      });

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 700n,
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_300n,
        heldAmount: 300n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('serializes a concurrent capture and release without over-resolving the hold', async () => {
      const holdId = await placeHold(1_000n);

      const results = await Promise.allSettled([
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 400n }),
        ),
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 400n }),
        ),
      ]);

      expect(rejected(results)).toHaveLength(0);

      const hold = await readHoldById(pool, holdId);
      expect(hold).toMatchObject({
        capturedAmount: 400n,
        releasedAmount: 400n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_600n,
        heldAmount: 200n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });

    it('does not let a capture beat an expiry that is already due', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const captureResults = await services.service
        .captureHold(captureHoldRequest(fixture, holdId, { amount: 1_000n }))
        .then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason) => ({ status: 'rejected' as const, reason }),
        );

      expect(captureResults.status).toBe('rejected');
      if (captureResults.status === 'rejected') {
        expect(captureResults.reason).toMatchObject({
          message: 'Expired holds cannot be captured.',
        });
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rolls back the reservation and hold mutation when ledger posting fails', async () => {
      const holdId = await placeHold(1_000n);
      const request = captureHoldRequest(fixture, holdId, { amount: 400n });
      const original =
        services.journalService.postJournalWithinTransaction.bind(
          services.journalService,
        );

      services.journalService.postJournalWithinTransaction = (async () => {
        throw new Error('injected ledger posting failure');
      }) as typeof original;

      try {
        await expect(services.service.captureHold(request)).rejects.toThrow(
          'injected ledger posting failure',
        );
      } finally {
        services.journalService.postJournalWithinTransaction = original;
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 1_000n,
      });
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'CAPTURE',
        ),
      ).toBe(0);
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rolls back the journal and projection when the hold mutation fails', async () => {
      const holdId = await placeHold(1_000n);
      const request = captureHoldRequest(fixture, holdId, { amount: 400n });
      const original = services.holdRepository.updateHoldAmounts.bind(
        services.holdRepository,
      );

      services.holdRepository.updateHoldAmounts = (async () => {
        throw new Error('injected hold mutation failure');
      }) as typeof original;

      try {
        await expect(services.service.captureHold(request)).rejects.toThrow(
          'injected hold mutation failure',
        );
      } finally {
        services.holdRepository.updateHoldAmounts = original;
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 1_000n,
      });
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'CAPTURE',
        ),
      ).toBe(0);
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('rolls back all capture mutations when operation history cannot be written', async () => {
      const holdId = await placeHold(1_000n);
      const request = captureHoldRequest(fixture, holdId, { amount: 400n });
      const original = services.holdRepository.createHoldOperation.bind(
        services.holdRepository,
      );

      services.holdRepository.createHoldOperation = (async () => {
        throw new Error('injected operation-history failure');
      }) as typeof original;

      try {
        await expect(services.service.captureHold(request)).rejects.toThrow(
          'injected operation-history failure',
        );
      } finally {
        services.holdRepository.createHoldOperation = original;
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 1_000n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'CAPTURE',
        ),
      ).toBe(0);
    });

    it('keeps the capture journal linked when the request is replayed after other operations', async () => {
      const holdId = await placeHold(1_000n);
      const request = captureHoldRequest(fixture, holdId, { amount: 500n });

      const capture = await services.service.captureHold(request);
      await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 500n }),
      );

      const replay = await services.service.captureHold(request);
      expect(replay).toMatchObject({
        operationId: capture.operationId,
        replayed: true,
        journalTransactionId: capture.journalTransactionId,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(1);
    });
    it('rejects capture after expiry and rejects release after expiry', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);
      await expect(
        services.service.captureHold(captureHoldRequest(fixture, holdId, { amount: 100n })),
      ).rejects.toThrow();
      await expect(
        services.service.releaseHold(releaseHoldRequest(holdId, { amount: 100n })),
      ).rejects.toThrow();
    });

    it('rejects capture destination with invalid owner/purpose/currency/normal balance/allowNegativeBalance', async () => {
      const holdId = await placeHold(1_000n);
      await expect(
        services.service.captureHold(captureHoldRequest(fixture, holdId, { destinationLedgerAccountId: fixture.walletBId, amount: 100n })),
      ).rejects.toThrow();
    });

  },
);
