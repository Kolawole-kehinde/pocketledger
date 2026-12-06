import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DATABASE } from '../../../infrastructure/database/database.provider.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../../infrastructure/database/database.types.js';
import {
  financialHolds,
  holdOperations,
  ledgerAccountBalances,
} from '../../../infrastructure/database/schema/index.js';
import type {
  FinancialHold,
  HoldOperation,
  LedgerAccountBalance,
  NewFinancialHold,
  NewHoldOperation,
} from '../../../infrastructure/database/schema/index.js';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import type {
  FinancialHoldStatus,
  FinancialHoldTerminalReason,
  HoldOperationType,
} from '../types/financial-hold.types.js';

interface ClockRow extends Record<string, unknown> {
  now: string;
}

@Injectable()
export class FinancialHoldRepository {
  constructor(
    @Inject(DATABASE)
    private readonly db: Database,
  ) {}

  // ---------------------------------------------------------------------------
  // HOLD QUERIES
  // ---------------------------------------------------------------------------

  async findHoldById(
    id: string,
    tx: DatabaseExecutor,
  ): Promise<FinancialHold | null> {
    const [hold] = await tx
      .select()
      .from(financialHolds)
      .where(eq(financialHolds.id, id))
      .limit(1);

    return hold ?? null;
  }

  async findHoldByIdForUpdate(
    id: string,
    tx: DatabaseTransaction,
  ): Promise<FinancialHold | null> {
    const [hold] = await tx
      .select()
      .from(financialHolds)
      .where(eq(financialHolds.id, id))
      .limit(1)
      .for('update');

    return hold ?? null;
  }

  // ---------------------------------------------------------------------------
  // IDEMPOTENCY / OPERATION QUERIES
  // ---------------------------------------------------------------------------

  async findOperationByIdempotencyKey(
    idempotencyScopeId: string,
    operationType: HoldOperationType,
    idempotencyKey: string,
    tx: DatabaseTransaction,
  ): Promise<HoldOperation | null> {
    const [operation] = await tx
      .select()
      .from(holdOperations)
      .where(
        and(
          eq(holdOperations.idempotencyScopeId, idempotencyScopeId),
          eq(holdOperations.operationType, operationType),
          eq(holdOperations.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);

    return operation ?? null;
  }

  /**
   * Serializes requests for the same idempotency tuple across all ledger
   * accounts. PostgreSQL releases transaction-scoped advisory locks on commit
   * or rollback, so a pooled connection cannot leak the lock to another
   * request.
   */
  async acquireIdempotencyLock(
    idempotencyScopeId: string,
    operationType: HoldOperationType,
    idempotencyKey: string,
    tx: DatabaseTransaction,
  ): Promise<void> {
    // Length prefixes keep distinct tuples from producing the same digest.
    const fingerprint = createHash('sha256')
      .update(`${idempotencyScopeId.length}:${idempotencyScopeId}`)
      .update(`${operationType.length}:${operationType}`)
      .update(`${idempotencyKey.length}:${idempotencyKey}`)
      .digest();

    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        ${fingerprint.readInt32BE(0)}::integer,
        ${fingerprint.readInt32BE(4)}::integer
      )
    `);
  }

  /**
   * Allocates the next operation sequence number for a hold.
   *
   * Callers must hold the `financial_holds` row lock for the hold before
   * calling this method. The row lock serializes every writer for a hold, so
   * the MAX read below cannot race with another operation for the same hold.
   * The `hold_operations_hold_sequence_unique` constraint remains the
   * database-level backstop.
   */
  async allocateNextOperationSequenceNumber(
    holdId: string,
    tx: DatabaseTransaction,
  ): Promise<number> {
    const [row] = await tx
      .select({
        maxSequence: sql<string>`coalesce(max(${holdOperations.sequenceNumber}), 0)`,
      })
      .from(holdOperations)
      .where(eq(holdOperations.holdId, holdId));

    return Number(row?.maxSequence ?? '0') + 1;
  }

  /**
   * Returns PostgreSQL statement time rather than transaction-start time.
   *
   * `now()` / `CURRENT_TIMESTAMP` are fixed at the start of a transaction;
   * a long-running transaction would otherwise evaluate expiry against a
   * stale instant. `clock_timestamp()` is the authoritative wall clock at
   * the moment the statement executes and is the single source of expiry
   * truth for policies and the expiry worker.
   */
  async getDatabaseNow(tx: DatabaseTransaction): Promise<Date> {
    // Drizzle's raw `execute` returns PostgreSQL timestamps as strings, so the
    // ISO-8601 text form is parsed explicitly into a Date.
    const result = await tx.execute<ClockRow>(
      sql`SELECT clock_timestamp()::text AS now`,
    );

    const raw = result.rows[0]?.now;

    if (!raw) {
      throw new Error('Failed to read PostgreSQL statement time.');
    }

    const now = new Date(raw);

    if (Number.isNaN(now.getTime())) {
      throw new Error('Failed to parse PostgreSQL statement time.');
    }

    return now;
  }

  // ---------------------------------------------------------------------------
  // HOLD CREATION
  // ---------------------------------------------------------------------------

  async createHold(
    data: NewFinancialHold,
    tx: DatabaseTransaction,
  ): Promise<FinancialHold> {
    const [hold] = await tx.insert(financialHolds).values(data).returning();

    if (!hold) {
      throw new Error('Failed to create financial hold.');
    }

    return hold;
  }

  async createHoldOperation(
    data: NewHoldOperation,
    tx: DatabaseTransaction,
  ): Promise<HoldOperation> {
    const [operation] = await tx
      .insert(holdOperations)
      .values(data)
      .returning();

    if (!operation) {
      throw new Error('Failed to create hold operation.');
    }

    return operation;
  }

  // ---------------------------------------------------------------------------
  // HOLD UPDATES
  // ---------------------------------------------------------------------------

  async updateHoldAmounts(
    data: {
      holdId: string;
      newCapturedAmount: bigint;
      newReleasedAmount: bigint;
      status: FinancialHoldStatus;
      terminalReason: FinancialHoldTerminalReason | null;
      updatedAt: Date;
    },
    tx: DatabaseTransaction,
  ): Promise<FinancialHold> {
    const [hold] = await tx
      .update(financialHolds)
      .set({
        capturedAmount: data.newCapturedAmount,
        releasedAmount: data.newReleasedAmount,
        status: data.status,
        terminalReason: data.terminalReason,
        updatedAt: data.updatedAt,
      })
      .where(eq(financialHolds.id, data.holdId))
      .returning();

    if (!hold) {
      throw new Error('Failed to update financial hold.');
    }

    return hold;
  }

  // ---------------------------------------------------------------------------
  // BALANCE PROJECTION HOLD AMOUNT UPDATES
  // ---------------------------------------------------------------------------

  async incrementHeldAmount(
    data: {
      ledgerAccountId: string;
      amount: bigint;
      updatedAt: Date;
    },
    tx: DatabaseTransaction,
  ): Promise<LedgerAccountBalance> {
    const [balance] = await tx
      .update(ledgerAccountBalances)
      .set({
        heldAmount: sql`${ledgerAccountBalances.heldAmount} + ${data.amount}`,
        version: sql`${ledgerAccountBalances.version} + 1`,
        updatedAt: data.updatedAt,
      })
      .where(eq(ledgerAccountBalances.ledgerAccountId, data.ledgerAccountId))
      .returning();

    if (!balance) {
      throw new Error('Failed to increment held amount.');
    }

    return balance;
  }

  async decrementHeldAmount(
    data: {
      ledgerAccountId: string;
      amount: bigint;
      updatedAt: Date;
    },
    tx: DatabaseTransaction,
  ): Promise<LedgerAccountBalance> {
    const [balance] = await tx
      .update(ledgerAccountBalances)
      .set({
        heldAmount: sql`${ledgerAccountBalances.heldAmount} - ${data.amount}`,
        version: sql`${ledgerAccountBalances.version} + 1`,
        updatedAt: data.updatedAt,
      })
      .where(
        and(
          eq(ledgerAccountBalances.ledgerAccountId, data.ledgerAccountId),
          gte(ledgerAccountBalances.heldAmount, data.amount.toString()),
        ),
      )
      .returning();

    if (!balance) {
      throw new Error(
        'Failed to decrement held amount. Balance projection may be missing or held amount may be insufficient.',
      );
    }

    return balance;
  }

  // ---------------------------------------------------------------------------
  // EXPIRY CANDIDATE DISCOVERY
  // ---------------------------------------------------------------------------

  async findExpiredActiveHolds(
    limit: number,
  ): Promise<Array<{ id: string; ledgerAccountId: string }>> {
    return this.db
      .select({
        id: financialHolds.id,
        ledgerAccountId: financialHolds.ledgerAccountId,
      })
      .from(financialHolds)
      .where(
        and(
          eq(financialHolds.status, 'ACTIVE'),
          lte(financialHolds.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .orderBy(asc(financialHolds.expiresAt), asc(financialHolds.id))
      .limit(limit);
  }

  /**
   * Remaining expired backlog and age of the oldest due hold, measured with
   * database time. Used by the worker to expose backlog/lag metrics after a
   * run, independently of the batch limit.
   */
  async findExpiredActiveHoldBacklog(): Promise<{
    backlog: number;
    oldestAgeMs: number | null;
  }> {
    const result = await this.db.execute<{
      backlog: string | number;
      oldest_age_ms: string | number | null;
    }>(sql`
      SELECT
        count(*)::int AS backlog,
        CASE
          WHEN min(${financialHolds.expiresAt}) IS NULL THEN NULL
          ELSE floor(
            extract(
              epoch FROM (clock_timestamp() - min(${financialHolds.expiresAt}))
            ) * 1000
          )::bigint
        END AS oldest_age_ms
      FROM ${financialHolds}
      WHERE ${financialHolds.status} = 'ACTIVE'
        AND ${financialHolds.expiresAt} <= clock_timestamp()
    `);

    const row = result.rows[0];

    return {
      backlog: Number(row?.backlog ?? 0),
      oldestAgeMs:
        row?.oldest_age_ms == null ? null : Number(row.oldest_age_ms),
    };
  }

  /**
   * Read-only reconciliation between the reservation recorded on each ACTIVE
   * hold and the `held_amount` projection of its ledger account.
   *
   * A discrepancy means either reserved funds exist without a matching hold or
   * a hold reservation is missing from the projection. Both indicate that
   * available-balance checks can no longer be trusted for that account.
   */
  async findHeldAmountDiscrepancies(limit = 100): Promise<
    Array<{
      ledgerAccountId: string;
      expectedHeldAmount: bigint;
      actualHeldAmount: bigint;
    }>
  > {
    const result = await this.db.execute<{
      ledger_account_id: string;
      expected_held_amount: string | number;
      actual_held_amount: string | number;
    }>(sql`
      WITH expected AS (
        SELECT
          ${financialHolds.ledgerAccountId} AS ledger_account_id,
          SUM(
            ${financialHolds.amount}
              - ${financialHolds.capturedAmount}
              - ${financialHolds.releasedAmount}
          ) AS held_amount
        FROM ${financialHolds}
        WHERE ${financialHolds.status} = 'ACTIVE'
        GROUP BY ${financialHolds.ledgerAccountId}
      )
      SELECT
        COALESCE(expected.ledger_account_id, balance.ledger_account_id)
          AS ledger_account_id,
        COALESCE(expected.held_amount, 0) AS expected_held_amount,
        COALESCE(balance.held_amount, 0) AS actual_held_amount
      FROM expected
      FULL OUTER JOIN ${ledgerAccountBalances} AS balance
        ON balance.ledger_account_id = expected.ledger_account_id
      WHERE COALESCE(expected.held_amount, 0)
        <> COALESCE(balance.held_amount, 0)
      ORDER BY ledger_account_id
      LIMIT ${limit}
    `);

    return result.rows.map((row) => ({
      ledgerAccountId: row.ledger_account_id,
      expectedHeldAmount: BigInt(row.expected_held_amount),
      actualHeldAmount: BigInt(row.actual_held_amount),
    }));
  }
}
