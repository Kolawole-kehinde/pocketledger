import { Inject, Injectable } from '@nestjs/common';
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
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type {
  FinancialHold,
  HoldOperation,
  NewFinancialHold,
  NewHoldOperation,
} from '../../../infrastructure/database/schema/index.js';
import {
  FinancialHoldSnapshot,
  FinancialHoldStatus,
} from '../types/financial-hold.types.js';
import { text } from 'stream/consumers';

@Injectable()
export class FinancialHoldRepository {
  constructor(
    @Inject('DATABASE')
    private readonly db: Database,
  ) {}

  async findHoldById(
    id: string,
    tx: DatabaseExecutor = this.db,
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
    executor: DatabaseTransaction,
  ): Promise<FinancialHold | null> {
    const [hold] = await executor
      .select()
      .from(financialHolds)
      .where(eq(financialHolds.id, id))
      .limit(1)
      .for('update');

    return hold ?? null;
  }

  async findOperationByIdempotencyKey(
    id: string,
    tx: DatabaseTransaction,
  ): Promise<HoldOperation | null> {
    const [hold] = await tx
      .select()
      .from(holdOperations)
      .where(eq(holdOperations.idempotencyKey, id))
      .limit(1);

    return hold ?? null;
  }

  async createHold(
    data: NewFinancialHold,
    tx: DatabaseTransaction,
  ): Promise<FinancialHold | null> {
    const [hold] = await tx.insert(financialHolds).values(data).returning();

    return hold ?? null;
  }

  async createHoldOperation(
    data: NewHoldOperation,
    tx: DatabaseTransaction,
  ): Promise<HoldOperation | null> {
    const [hold] = await tx.insert(holdOperations).values(data).returning();

    return hold ?? null;
  }

  async updateHoldAmounts(
    data: {
      holdId: string;
      capturedAmount: bigint;
      releasedAmount: bigint;
      status: FinancialHoldStatus;
      updatedAt?: Date;
    },
    tx: DatabaseTransaction,
  ): Promise<FinancialHold | null> {
    const [hold] = await tx
      .update(financialHolds)
      .set({
        capturedAmount: data.capturedAmount,
        releasedAmount: data.releasedAmount,
        status: data.status,
        updatedAt: data.updatedAt,
      })
      .where(eq(financialHolds.id, data.holdId))
      .returning();

    return hold ?? null;
  }

  async incrementHeldAmount(
    data: {
      ledgerAccountId: string;
      amount: bigint;
      updatedAt?: Date;
    },
    tx: DatabaseTransaction,
  ) {
    const [balance] = await tx
      .update(ledgerAccountBalances)
      .set({
        heldAmount: sql`${ledgerAccountBalances.heldAmount} + ${data.amount}`,
        version: sql`${ledgerAccountBalances.version} + 1`,
        updatedAt: data.updatedAt ?? new Date(),
      })
      .where(eq(ledgerAccountBalances.ledgerAccountId, data.ledgerAccountId))
      .returning();

    return balance ?? null;
  }

  async decrementHeldAmount(
    data: {
      ledgerAccountId: string;
      amount: bigint;
      updatedAt?: Date;
    },
    tx: DatabaseTransaction,
  ) {
    const [balance] = await tx
      .update(ledgerAccountBalances)
      .set({
        heldAmount: sql`${ledgerAccountBalances.heldAmount} - ${data.amount}`,
        version: sql`${ledgerAccountBalances.version} + 1`, // Always + 1
        updatedAt: data.updatedAt ?? new Date(),
      })
      .where(eq(ledgerAccountBalances.ledgerAccountId, data.ledgerAccountId))
      .returning();

    return balance ?? null;
  }

  async findExpiredActiveHolds(
    now: Date,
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
          lte(financialHolds.expiresAt, now),
        ),
      )
      .orderBy(asc(financialHolds.expiresAt), asc(financialHolds.id))
      .limit(limit);
  }
}
