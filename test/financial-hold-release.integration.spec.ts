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
  readOperation,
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
  'Financial Hold RELEASE with real PostgreSQL transactions',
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

    it('fully releases a hold, returns the reservation and records history', async () => {
      const holdId = await placeHold(1_000n);

      const result = await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 1_000n }),
      );

      expect(result).toMatchObject({
        holdId,
        status: 'RELEASED',
        replayed: false,
        journalTransactionId: null,
      });

      expect(await readHoldById(pool, holdId)).toMatchObject({
        amount: 1_000n,
        capturedAmount: 0n,
        releasedAmount: 1_000n,
        status: 'RELEASED',
        terminalReason: 'RELEASED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
        version: 2n,
      });

      const operations = await readHoldOperations(pool, holdId);
      expect(operations.map((operation) => operation.operationType)).toEqual([
        'PLACE',
        'RELEASE',
      ]);
      expect(operations.map((operation) => operation.sequenceNumber)).toEqual([
        1, 2,
      ]);
      expect(operations[0].resultingStatus).toBe('ACTIVE');
      expect(operations[1].journalTransactionId).toBeNull();
      expect(operations[1].amount).toBe(1_000n);
      expect(operations[1].resultingStatus).toBe('RELEASED');

      // RELEASE only returns reserved funds; it must not post a journal.
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('supports partial releases and a final release', async () => {
      const holdId = await placeHold(1_000n);

      const first = await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 300n }),
      );
      expect(first.status).toBe('ACTIVE');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 300n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 700n,
      });

      const second = await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 400n }),
      );
      expect(second.status).toBe('ACTIVE');
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 300n,
      });

      const final = await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 300n }),
      );
      expect(final.status).toBe('RELEASED');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 1_000n,
        status: 'RELEASED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });

      const operations = await readHoldOperations(pool, holdId);
      expect(operations.map((operation) => operation.sequenceNumber)).toEqual([
        1, 2, 3, 4,
      ]);
    });

    it('releases only the remaining amount after a partial capture', async () => {
      const holdId = await placeHold(1_000n);

      const capture = await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 400n }),
      );
      expect(capture.status).toBe('ACTIVE');

      await expect(
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 700n }),
        ),
      ).rejects.toThrow('Release amount exceeds the remaining hold amount.');

      const release = await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 600n }),
      );
      expect(release.status).toBe('SETTLED');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 400n,
        releasedAmount: 600n,
        status: 'SETTLED',
        terminalReason: 'SETTLED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_600n,
        heldAmount: 0n,
      });
    });

    it('rejects releases that exceed the remaining reservation', async () => {
      const holdId = await placeHold(1_000n);

      await expect(
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 1_001n }),
        ),
      ).rejects.toThrow('Release amount exceeds the remaining hold amount.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(1);
    });

    it('rejects zero and negative release amounts', async () => {
      const holdId = await placeHold(1_000n);

      await expect(
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 0n }),
        ),
      ).rejects.toThrow('Release amount must be greater than zero.');

      await expect(
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: -5n }),
        ),
      ).rejects.toThrow('Release amount must be greater than zero.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(1);
    });

    it('rejects release of a terminal hold', async () => {
      const holdId = await placeHold(1_000n);

      await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 1_000n }),
      );

      await expect(
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 1n }),
        ),
      ).rejects.toThrow('Only active holds can be released.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 1_000n,
        status: 'RELEASED',
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
    });

    it('rejects release of an expired hold so only expiry can resolve it', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      await expect(
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 1_000n }),
        ),
      ).rejects.toMatchObject({
        code: 'HOLD_EXPIRED',
        message: 'Expired holds cannot be released; they must be expired.',
      });

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
        terminalReason: null,
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(1);
    });

    it('allows release while the held account is frozen', async () => {
      const holdId = await placeHold(1_000n);

      await pool.query(
        `UPDATE ledger_accounts SET status = 'FROZEN' WHERE id = $1`,
        [fixture.walletAId],
      );

      const result = await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 1_000n }),
      );

      expect(result.status).toBe('RELEASED');
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });
    });

    it('replays a committed release without mutating state again', async () => {
      const holdId = await placeHold(1_000n);
      const request = releaseHoldRequest(holdId, { amount: 400n });

      const first = await services.service.releaseHold(request);
      const beforeHold = await readHoldById(pool, holdId);
      const beforeBalance = await readBalance(pool, fixture.walletAId);

      const replay = await services.service.releaseHold(request);

      expect(replay).toMatchObject({
        holdId,
        operationId: first.operationId,
        status: 'ACTIVE',
        replayed: true,
        journalTransactionId: null,
      });
      expect(await readHoldById(pool, holdId)).toEqual(beforeHold);
      expect(await readBalance(pool, fixture.walletAId)).toEqual(beforeBalance);
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'RELEASE',
        ),
      ).toBe(1);
    });

    it('rejects idempotency-key reuse with a different request hash', async () => {
      const holdId = await placeHold(1_000n);
      const original = releaseHoldRequest(holdId, { amount: 100n });

      await services.service.releaseHold(original);

      const conflicting = releaseHoldRequest(holdId, {
        amount: 200n,
        idempotencyScopeId: original.idempotencyScopeId,
        idempotencyKey: original.idempotencyKey,
        requestHash: hashRequest('different-release-request'),
      });

      await expect(services.service.releaseHold(conflicting)).rejects.toThrow(
        'Idempotency key was reused with a different request.',
      );

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 100n,
      });
      expect(
        await countOperations(
          pool,
          original.idempotencyScopeId,
          original.idempotencyKey,
          'RELEASE',
        ),
      ).toBe(1);
    });

    it('serializes concurrent duplicate releases into one operation', async () => {
      const holdId = await placeHold(1_000n);
      const request = releaseHoldRequest(holdId, { amount: 400n });

      const results = await Promise.allSettled([
        services.service.releaseHold(request),
        services.service.releaseHold(request),
      ]);

      expect(rejected(results)).toHaveLength(0);
      const [first, second] = fulfilled(results);
      expect(first.operationId).toBe(second.operationId);
      expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 400n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 600n,
      });
      expect(
        await countOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'RELEASE',
        ),
      ).toBe(1);
    });

    it('prevents concurrent releases from together exceeding the reservation', async () => {
      const holdId = await placeHold(1_000n);

      const results = await Promise.allSettled([
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 700n }),
        ),
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 700n }),
        ),
      ]);

      expect(fulfilled(results)).toHaveLength(1);
      expect(rejected(results)).toHaveLength(1);
      expect(rejected(results)[0].reason).toMatchObject({
        message: 'Release amount exceeds the remaining hold amount.',
      });

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 700n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 300n,
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
    });

    it('rolls back the reservation and history when the hold update fails', async () => {
      const holdId = await placeHold(1_000n);
      const request = releaseHoldRequest(holdId, { amount: 400n });
      const original = services.holdRepository.updateHoldAmounts.bind(
        services.holdRepository,
      );

      services.holdRepository.updateHoldAmounts = (async () => {
        throw new Error('injected release hold mutation failure');
      }) as typeof original;

      try {
        await expect(services.service.releaseHold(request)).rejects.toThrow(
          'injected release hold mutation failure',
        );
      } finally {
        services.holdRepository.updateHoldAmounts = original;
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 1_000n,
      });
      expect(
        await readOperation(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'RELEASE',
        ),
      ).toBeUndefined();
    });

    it('rolls back the reservation when operation history cannot be written', async () => {
      const holdId = await placeHold(1_000n);
      const request = releaseHoldRequest(holdId, { amount: 400n });
      const original = services.holdRepository.createHoldOperation.bind(
        services.holdRepository,
      );

      services.holdRepository.createHoldOperation = (async () => {
        throw new Error('injected release history failure');
      }) as typeof original;

      try {
        await expect(services.service.releaseHold(request)).rejects.toThrow(
          'injected release history failure',
        );
      } finally {
        services.holdRepository.createHoldOperation = original;
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 1_000n,
      });
      expect(
        await readOperation(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
          'RELEASE',
        ),
      ).toBeUndefined();
    });
    it('rejects release after expiry', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);
      await expect(services.service.releaseHold(releaseHoldRequest(holdId, { amount: 100n }))).rejects.toThrow();
    });

  },
);
