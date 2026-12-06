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
  expireHoldRequest,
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
import { buildExpireHoldRequest } from '../src/modules/financial-hold/utils/expiry-request.js';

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
  'Financial Hold EXPIRE with real PostgreSQL transactions',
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

    async function placeHold(
      amount = 1_000n,
      expiresAt: Date | null = null,
    ): Promise<string> {
      const result = await services.service.placeHold(
        placeHoldRequest(fixture, fixture.walletAId, {
          amount,
          expiresAt,
          reference: randomUUID(),
        }),
      );

      return result.holdId;
    }

    it('expires a due hold, releases the reservation and records history', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const request = buildExpireHoldRequest(holdId);
      const result = await services.service.expireHold(request);

      expect(result).toMatchObject({
        holdId,
        status: 'EXPIRED',
        replayed: false,
        journalTransactionId: null,
      });

      expect(await readHoldById(pool, holdId)).toMatchObject({
        amount: 1_000n,
        capturedAmount: 0n,
        releasedAmount: 1_000n,
        status: 'EXPIRED',
        terminalReason: 'EXPIRED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
        version: 2n,
      });

      const operations = await readHoldOperations(pool, holdId);
      expect(operations.map((operation) => operation.operationType)).toEqual([
        'PLACE',
        'EXPIRE',
      ]);
      expect(operations.map((operation) => operation.sequenceNumber)).toEqual([
        1, 2,
      ]);
      expect(operations[0].resultingStatus).toBe('ACTIVE');
      expect(operations[1]).toMatchObject({
        amount: 1_000n,
        journalTransactionId: null,
        resultingStatus: 'EXPIRED',
        idempotencyScopeId: holdId,
        idempotencyKey: 'expire',
      });

      // EXPIRE only returns reserved funds; it must not post a journal.
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('releases the remaining amount and settles after a partial capture (Design B)', async () => {
      const holdId = await placeHold(1_000n);

      const capture = await services.service.captureHold(
        captureHoldRequest(fixture, holdId, { amount: 300n }),
      );
      expect(capture.status).toBe('ACTIVE');

      await forceHoldExpiry(pool, holdId);

      const result = await services.service.expireHold(
        buildExpireHoldRequest(holdId),
      );

      // Design B: a hold that captured any amount settles when its remaining
      // reservation expires; it is never EXPIRED.
      expect(result.status).toBe('SETTLED');
      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 300n,
        releasedAmount: 700n,
        status: 'SETTLED',
        terminalReason: 'SETTLED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 999_700n,
        heldAmount: 0n,
      });

      const operations = await readHoldOperations(pool, holdId);
      expect(operations.map((operation) => operation.operationType)).toEqual([
        'PLACE',
        'CAPTURE',
        'EXPIRE',
      ]);
      expect(operations[2]).toMatchObject({
        amount: 700n,
        resultingStatus: 'SETTLED',
      });
    });

    it('rejects a hold that has no configured expiry', async () => {
      const holdId = await placeHold(1_000n);

      await expect(
        services.service.expireHold(expireHoldRequest(holdId)),
      ).rejects.toThrow('Hold has no expiry time.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(1);
    });

    it('rejects a hold that has not reached its expiry time', async () => {
      const holdId = await placeHold(
        1_000n,
        new Date(Date.now() + 60 * 60 * 1_000),
      );

      await expect(
        services.service.expireHold(expireHoldRequest(holdId)),
      ).rejects.toThrow('Hold has not reached its expiry time.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
      });
    });

    it('rejects a second expiry with a different idempotency tuple', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      await services.service.expireHold(buildExpireHoldRequest(holdId));

      await expect(
        services.service.expireHold(expireHoldRequest(holdId)),
      ).rejects.toThrow('Only active holds can expire.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 1_000n,
        status: 'EXPIRED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 0n,
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
    });

    it('rejects expiry of a hold that was already released', async () => {
      const holdId = await placeHold(1_000n);

      await services.service.releaseHold(
        releaseHoldRequest(holdId, { amount: 1_000n }),
      );

      await forceHoldExpiry(pool, holdId);

      await expect(
        services.service.expireHold(buildExpireHoldRequest(holdId)),
      ).rejects.toThrow('Only active holds can expire.');

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 1_000n,
        status: 'RELEASED',
      });
    });

    it('replays a committed expiry without releasing again', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const request = buildExpireHoldRequest(holdId);
      const first = await services.service.expireHold(request);
      const beforeHold = await readHoldById(pool, holdId);
      const beforeBalance = await readBalance(pool, fixture.walletAId);

      const replay = await services.service.expireHold(request);

      expect(replay).toMatchObject({
        holdId,
        operationId: first.operationId,
        status: 'EXPIRED',
        replayed: true,
        journalTransactionId: null,
      });
      expect(await readHoldById(pool, holdId)).toEqual(beforeHold);
      expect(await readBalance(pool, fixture.walletAId)).toEqual(beforeBalance);
      expect(await countOperations(pool, holdId, 'expire', 'EXPIRE')).toBe(1);
    });

    it('rejects idempotency-key reuse with a different request hash', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const original = buildExpireHoldRequest(holdId);
      await services.service.expireHold(original);

      const conflicting = {
        ...original,
        reference: `EXPIRE-CONFLICT-${randomUUID()}`,
        requestHash: hashRequest('different-expire-request'),
      };

      await expect(services.service.expireHold(conflicting)).rejects.toThrow(
        'Idempotency key was reused with a different request.',
      );

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 1_000n,
        status: 'EXPIRED',
      });
      expect(
        await readOperation(pool, holdId, 'expire', 'EXPIRE'),
      ).toBeDefined();
    });

    it('serializes concurrent duplicate expiries into one operation', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const request = buildExpireHoldRequest(holdId);
      const results = await Promise.allSettled([
        services.service.expireHold(request),
        services.service.expireHold(request),
      ]);

      expect(rejected(results)).toHaveLength(0);
      const [first, second] = fulfilled(results);
      expect(first.operationId).toBe(second.operationId);
      expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 1_000n,
        status: 'EXPIRED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
    });

    it('wins against a concurrent capture once the hold is due', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const results = await Promise.allSettled([
        services.service.expireHold(buildExpireHoldRequest(holdId)),
        services.service.captureHold(
          captureHoldRequest(fixture, holdId, { amount: 1_000n }),
        ),
      ]);

      expect(fulfilled(results)).toHaveLength(1);
      expect(rejected(results)).toHaveLength(1);

      // Whichever transaction wins the race, CAPTURE must be rejected. If the
      // expiry commits first the hold is no longer ACTIVE; if the capture
      // reads first it observes a due expiry. Both are valid policy rejections.
      expect(rejected(results)[0].reason).toMatchObject({
        name: 'HoldPolicyError',
      });
      expect([
        'Expired holds cannot be captured.',
        'Only active holds can be captured.',
      ]).toContain((rejected(results)[0].reason as Error).message);

      expect(await readHoldById(pool, holdId)).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 1_000n,
        status: 'EXPIRED',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });
      expect(
        await countJournalsForSourceModule(
          pool,
          'financial-hold',
          fixture.currencyCode,
        ),
      ).toBe(0);
    });

    it('resolves a concurrent expiry and release exactly once', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const results = await Promise.allSettled([
        services.service.expireHold(buildExpireHoldRequest(holdId)),
        services.service.releaseHold(
          releaseHoldRequest(holdId, { amount: 1_000n }),
        ),
      ]);

      expect(fulfilled(results)).toHaveLength(1);
      expect(rejected(results)).toHaveLength(1);

      const hold = await readHoldById(pool, holdId);
      expect(hold).toMatchObject({
        capturedAmount: 0n,
        releasedAmount: 1_000n,
      });
      expect(['EXPIRED', 'RELEASED']).toContain(hold?.status);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
    });

    it('allows expiry while the held account is frozen', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      await pool.query(
        `UPDATE ledger_accounts SET status = 'FROZEN' WHERE id = $1`,
        [fixture.walletAId],
      );

      const result = await services.service.expireHold(
        buildExpireHoldRequest(holdId),
      );

      expect(result.status).toBe('EXPIRED');
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });
    });

    it('rolls back the reservation when operation history cannot be written', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const request = buildExpireHoldRequest(holdId);
      const original = services.holdRepository.createHoldOperation.bind(
        services.holdRepository,
      );

      services.holdRepository.createHoldOperation = (async () => {
        throw new Error('injected expire history failure');
      }) as typeof original;

      try {
        await expect(services.service.expireHold(request)).rejects.toThrow(
          'injected expire history failure',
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
        await readOperation(pool, holdId, 'expire', 'EXPIRE'),
      ).toBeUndefined();
    });
  },
);
