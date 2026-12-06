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
  countPlaceOperations,
  createFinancialHoldFixture,
  createFinancialHoldServices,
  hashRequest,
  placeHoldRequest,
  readHoldByReference,
  readHoldsForScope,
  readPlaceOperation,
  type FinancialHoldFixture,
  type FinancialHoldServices,
} from './financial-hold-test-support.js';

function fulfilledValues<T>(results: PromiseSettledResult<T>[]): T[] {
  expect(results.every((result) => result.status === 'fulfilled')).toBe(true);

  return results.map((result) => {
    if (result.status !== 'fulfilled') throw result.reason;
    return result.value;
  });
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Financial Hold PLACE idempotency with real PostgreSQL transactions',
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

    it('creates one hold for concurrent duplicate requests targeting the same account', async () => {
      const reference = randomUUID();
      const requestHash = hashRequest('same-account-duplicate');
      const tuple = {
        idempotencyScopeId: randomUUID(),
        idempotencyKey: randomUUID(),
      };
      const overrides = {
        ...tuple,
        reference,
        sourceReference: reference,
        requestHash,
      };

      const results = await Promise.allSettled([
        services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, overrides),
        ),
        services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, overrides),
        ),
      ]);

      const [first, second] = fulfilledValues(results);
      expect(first).toMatchObject({
        holdId: second.holdId,
        operationId: second.operationId,
        status: second.status,
      });
      expect(
        results.filter((result) => result.status === 'rejected'),
      ).toHaveLength(0);
      expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);

      expect(
        await readHoldsForScope(pool, tuple.idempotencyScopeId),
      ).toHaveLength(1);
      expect(
        await countPlaceOperations(
          pool,
          tuple.idempotencyScopeId,
          tuple.idempotencyKey,
        ),
      ).toBe(1);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
        version: 1n,
      });
      expect(await readBalance(pool, fixture.walletBId)).toMatchObject({
        heldAmount: 0n,
        version: 0n,
      });
    });

    it('creates one hold for concurrent duplicate requests targeting different accounts', async () => {
      const reference = randomUUID();
      const requestHash = hashRequest('cross-account-duplicate');
      const tuple = {
        idempotencyScopeId: randomUUID(),
        idempotencyKey: randomUUID(),
      };
      const overrides = {
        ...tuple,
        reference,
        sourceReference: reference,
        requestHash,
      };

      const results = await Promise.allSettled([
        services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletAId, overrides),
        ),
        services.service.placeHold(
          placeHoldRequest(fixture, fixture.walletBId, overrides),
        ),
      ]);

      const [first, second] = fulfilledValues(results);
      expect(first).toMatchObject({
        holdId: second.holdId,
        operationId: second.operationId,
        status: second.status,
      });
      expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);

      const holds = await readHoldsForScope(pool, tuple.idempotencyScopeId);
      expect(holds).toHaveLength(1);
      expect([fixture.walletAId, fixture.walletBId]).toContain(
        holds[0].ledgerAccountId,
      );

      const otherAccountId =
        holds[0].ledgerAccountId === fixture.walletAId
          ? fixture.walletBId
          : fixture.walletAId;
      expect(await readBalance(pool, holds[0].ledgerAccountId)).toMatchObject({
        heldAmount: 1_000n,
        version: 1n,
      });
      expect(await readBalance(pool, otherAccountId)).toMatchObject({
        heldAmount: 0n,
        version: 0n,
      });
      expect(
        await countPlaceOperations(
          pool,
          tuple.idempotencyScopeId,
          tuple.idempotencyKey,
        ),
      ).toBe(1);
    });

    it('rejects the loser of a concurrent duplicate tuple when request hashes differ', async () => {
      const tuple = {
        idempotencyScopeId: randomUUID(),
        idempotencyKey: randomUUID(),
      };
      const requestA = placeHoldRequest(fixture, fixture.walletAId, {
        ...tuple,
        reference: randomUUID(),
        requestHash: hashRequest('different-hash-a'),
      });
      const requestB = placeHoldRequest(fixture, fixture.walletBId, {
        ...tuple,
        reference: randomUUID(),
        requestHash: hashRequest('different-hash-b'),
      });

      const results = await Promise.allSettled([
        services.service.placeHold(requestA),
        services.service.placeHold(requestB),
      ]);

      const fulfilled = results.filter(
        (
          result,
        ): result is PromiseFulfilledResult<
          Awaited<ReturnType<typeof services.service.placeHold>>
        > => result.status === 'fulfilled',
      );
      const rejected = results.filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({
        message: 'Idempotency key was reused with a different request.',
      });

      const holds = await readHoldsForScope(pool, tuple.idempotencyScopeId);
      expect(holds).toHaveLength(1);
      expect(
        await countPlaceOperations(
          pool,
          tuple.idempotencyScopeId,
          tuple.idempotencyKey,
        ),
      ).toBe(1);

      const operation = await readPlaceOperation(
        pool,
        tuple.idempotencyScopeId,
        tuple.idempotencyKey,
      );
      expect([requestA.requestHash, requestB.requestHash]).toContain(
        operation?.requestHash,
      );

      const otherAccountId =
        holds[0].ledgerAccountId === fixture.walletAId
          ? fixture.walletBId
          : fixture.walletAId;
      expect(await readBalance(pool, holds[0].ledgerAccountId)).toMatchObject({
        heldAmount: 1_000n,
        version: 1n,
      });
      expect(await readBalance(pool, otherAccountId)).toMatchObject({
        heldAmount: 0n,
        version: 0n,
      });
    });

    it('allows concurrent requests with different idempotency keys to succeed', async () => {
      const started = Date.now();
      const idempotencyScopeId = randomUUID();
      const requestA = placeHoldRequest(fixture, fixture.walletAId, {
        idempotencyScopeId,
        idempotencyKey: randomUUID(),
        reference: randomUUID(),
      });
      const requestB = placeHoldRequest(fixture, fixture.walletBId, {
        idempotencyScopeId,
        idempotencyKey: randomUUID(),
        reference: randomUUID(),
      });

      const results = await Promise.allSettled([
        services.service.placeHold(requestA),
        services.service.placeHold(requestB),
      ]);

      const [first, second] = fulfilledValues(results);
      expect(first.replayed).toBe(false);
      expect(second.replayed).toBe(false);
      expect(first.holdId).not.toBe(second.holdId);
      expect(Date.now() - started).toBeLessThan(3_000);

      expect(await readHoldsForScope(pool, idempotencyScopeId)).toHaveLength(2);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
        version: 1n,
      });
      expect(await readBalance(pool, fixture.walletBId)).toMatchObject({
        heldAmount: 1_000n,
        version: 1n,
      });
    });

    it('rolls back hold creation, held-balance increment and operation history together', async () => {
      const request = placeHoldRequest(fixture, fixture.walletAId, {
        idempotencyScopeId: randomUUID(),
        idempotencyKey: randomUUID(),
        reference: randomUUID(),
      });
      const original = services.holdRepository.createHoldOperation.bind(
        services.holdRepository,
      );
      services.holdRepository.createHoldOperation = (async () => {
        throw new Error('injected operation-history failure');
      }) as typeof original;

      try {
        await expect(services.service.placeHold(request)).rejects.toThrow(
          'injected operation-history failure',
        );
      } finally {
        services.holdRepository.createHoldOperation = original;
      }

      expect(
        await readHoldByReference(pool, request.reference),
      ).toBeUndefined();
      expect(
        await countPlaceOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
        ),
      ).toBe(0);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 0n,
        version: 0n,
      });
    });

    it('replays an already committed PLACE operation without mutating balances', async () => {
      const request = placeHoldRequest(fixture, fixture.walletAId, {
        idempotencyScopeId: randomUUID(),
        idempotencyKey: randomUUID(),
        reference: randomUUID(),
      });

      const first = await services.service.placeHold(request);
      const replay = await services.service.placeHold(request);

      expect(first.replayed).toBe(false);
      expect(replay).toMatchObject({
        holdId: first.holdId,
        operationId: first.operationId,
        status: first.status,
        replayed: true,
      });
      expect(
        await readHoldsForScope(pool, request.idempotencyScopeId),
      ).toHaveLength(1);
      expect(
        await countPlaceOperations(
          pool,
          request.idempotencyScopeId,
          request.idempotencyKey,
        ),
      ).toBe(1);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
        version: 1n,
      });
    });

    it('still enforces actor identity through the PLACE policy entry point', async () => {
      const request = placeHoldRequest(fixture, fixture.walletAId, {
        idempotencyScopeId: randomUUID(),
        idempotencyKey: randomUUID(),
        reference: randomUUID(),
        actor: { type: 'USER', id: null },
      });

      await expect(services.service.placeHold(request)).rejects.toThrow(
        'USER actors must have a user ID.',
      );

      expect(
        await readHoldByReference(pool, request.reference),
      ).toBeUndefined();
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 0n,
        version: 0n,
      });
    });
  },
);
