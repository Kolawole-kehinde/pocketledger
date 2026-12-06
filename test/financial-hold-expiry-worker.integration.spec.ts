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
  createFinancialHoldFixture,
  createFinancialHoldServices,
  forceHoldExpiry,
  placeHoldRequest,
  readHoldById,
  readHoldOperations,
  type FinancialHoldFixture,
  type FinancialHoldServices,
} from './financial-hold-test-support.js';
import {
  DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS,
  FinancialHoldExpiryWorker,
  type FinancialHoldExpiryWorkerOptions,
} from '../src/modules/financial-hold/workers/financial-hold-expiry.worker.js';

function createWorker(
  services: FinancialHoldServices,
  options: Partial<FinancialHoldExpiryWorkerOptions> = {},
): FinancialHoldExpiryWorker {
  return new FinancialHoldExpiryWorker(services.service, {
    ...DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS,
    intervalMs: 60 * 60 * 1_000,
    ...options,
  });
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Financial Hold expiry worker with real PostgreSQL transactions',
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

      // Integration suites share a single PostgreSQL database and run in
      // parallel. The expiry worker scans globally in production, so scope this
      // suite's discovery to its own fixture accounts to keep the assertions
      // deterministic. The real discovery query still runs through the bound
      // original method; only the candidate list is narrowed to this fixture.
      const fixtureAccountIds = new Set(fixture.accountIds);
      const discoverHolds = services.service.findExpiredHolds.bind(
        services.service,
      );

      services.service.findExpiredHolds = async (limit) => {
        const candidates = await discoverHolds(1_000);

        return candidates
          .filter((candidate) =>
            fixtureAccountIds.has(candidate.ledgerAccountId),
          )
          .slice(0, limit);
      };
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

    it('expires every due hold and leaves non-due holds untouched', async () => {
      const dueHoldIds = await Promise.all([
        placeHold(1_000n),
        placeHold(500n),
        placeHold(250n),
      ]);
      const notDueIds = await Promise.all([
        placeHold(1_000n, new Date(Date.now() + 60 * 60 * 1_000)),
        placeHold(1_000n),
      ]);

      for (const holdId of dueHoldIds) {
        await forceHoldExpiry(pool, holdId);
      }

      const summary = await createWorker(services).runOnce();

      expect(summary).toMatchObject({
        batches: 1,
        examined: 3,
        expired: 3,
        replayed: 0,
        failed: 0,
      });
      expect(Number.isInteger(summary.backlog)).toBe(true);
      expect(summary.backlog).toBeGreaterThanOrEqual(0);
      expect(
        summary.oldestAgeMs === null ||
          (Number.isInteger(summary.oldestAgeMs) && summary.oldestAgeMs >= 0),
      ).toBe(true);

      for (const holdId of dueHoldIds) {
        expect(await readHoldById(pool, holdId)).toMatchObject({
          status: 'EXPIRED',
        });
        expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
      }

      for (const holdId of notDueIds) {
        expect(await readHoldById(pool, holdId)).toMatchObject({
          status: 'ACTIVE',
          releasedAmount: 0n,
        });
      }

      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 2_000n,
      });
    });

    it('bounds a run by batch size and maximum batches', async () => {
      const holdIds = await Promise.all(
        Array.from({ length: 5 }, () => placeHold(100n)),
      );

      for (const holdId of holdIds) {
        await forceHoldExpiry(pool, holdId);
      }

      const summary = await createWorker(services, {
        batchSize: 2,
        maxBatchesPerRun: 2,
      }).runOnce();

      expect(summary).toMatchObject({
        batches: 2,
        examined: 4,
        expired: 4,
        replayed: 0,
        failed: 0,
      });
      // One of the five due holds is still ACTIVE, so the backlog must include
      // at least the hold this run left behind.
      expect(summary.backlog).toBeGreaterThanOrEqual(1);
      expect(summary.oldestAgeMs).not.toBeNull();

      const statuses = await Promise.all(
        holdIds.map(
          async (holdId) => (await readHoldById(pool, holdId))?.status,
        ),
      );
      expect(statuses.filter((status) => status === 'EXPIRED')).toHaveLength(4);
      expect(statuses.filter((status) => status === 'ACTIVE')).toHaveLength(1);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 100n,
      });
    });

    it('is safe to run repeatedly without releasing twice', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const worker = createWorker(services);
      const first = await worker.runOnce();
      const second = await worker.runOnce();

      expect(first).toMatchObject({ expired: 1, failed: 0 });
      expect(second).toMatchObject({
        batches: 0,
        examined: 0,
        expired: 0,
        replayed: 0,
        failed: 0,
      });

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 1_000n,
        status: 'EXPIRED',
      });
      expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 0n,
        version: 2n,
      });
    });

    it('cooperates with a second worker instance without double release', async () => {
      const holdIds = await Promise.all(
        Array.from({ length: 4 }, () => placeHold(500n)),
      );

      for (const holdId of holdIds) {
        await forceHoldExpiry(pool, holdId);
      }

      const [first, second] = await Promise.all([
        createWorker(services).runOnce(),
        createWorker(services).runOnce(),
      ]);

      expect(first.failed + second.failed).toBe(0);
      expect(first.expired + second.expired).toBe(4);
      expect(first.examined + second.examined).toBeGreaterThanOrEqual(4);

      for (const holdId of holdIds) {
        expect(await readHoldById(pool, holdId)).toMatchObject({
          releasedAmount: 500n,
          status: 'EXPIRED',
        });
        expect(await readHoldOperations(pool, holdId)).toHaveLength(2);
      }

      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        postedBalance: 1_000_000n,
        heldAmount: 0n,
      });
    });

    it('stops a run instead of spinning when every candidate fails', async () => {
      const holdId = await placeHold(1_000n);
      await forceHoldExpiry(pool, holdId);

      const original = services.service.expireHold.bind(services.service);
      let attempts = 0;

      services.service.expireHold = (async () => {
        attempts++;
        throw new Error('simulated expiry dependency outage');
      }) as typeof original;

      try {
        const summary = await createWorker(services, {
          batchSize: 10,
          maxBatchesPerRun: 10,
        }).runOnce();

        expect(summary).toMatchObject({
          batches: 1,
          examined: 1,
          expired: 0,
          replayed: 0,
          failed: 1,
        });
        // The failed hold is still due, so it remains in the backlog.
        expect(summary.backlog).toBeGreaterThanOrEqual(1);
        expect(summary.oldestAgeMs).not.toBeNull();
        expect(attempts).toBe(1);
      } finally {
        services.service.expireHold = original;
      }

      expect(await readHoldById(pool, holdId)).toMatchObject({
        releasedAmount: 0n,
        status: 'ACTIVE',
      });
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 1_000n,
      });
    });

    it('continues with the rest of a batch after one hold fails', async () => {
      const holdIds = await Promise.all(
        Array.from({ length: 3 }, () => placeHold(250n)),
      );

      for (const holdId of holdIds) {
        await forceHoldExpiry(pool, holdId);
      }

      const original = services.service.expireHold.bind(services.service);
      let attempts = 0;

      services.service.expireHold = (async (request) => {
        attempts++;

        if (attempts === 1) {
          throw new Error('simulated expiry failure for one hold');
        }

        return original(request);
      }) as typeof original;

      let summary;

      try {
        summary = await createWorker(services, {
          batchSize: 10,
          maxBatchesPerRun: 1,
        }).runOnce();
      } finally {
        services.service.expireHold = original;
      }

      expect(summary).toMatchObject({
        batches: 1,
        examined: 3,
        expired: 2,
        failed: 1,
      });

      const statuses = await Promise.all(
        holdIds.map(
          async (holdId) => (await readHoldById(pool, holdId))?.status,
        ),
      );
      expect(statuses.filter((status) => status === 'EXPIRED')).toHaveLength(2);
      expect(statuses.filter((status) => status === 'ACTIVE')).toHaveLength(1);
      expect(await readBalance(pool, fixture.walletAId)).toMatchObject({
        heldAmount: 250n,
      });
    });
  },
);
