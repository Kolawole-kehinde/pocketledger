import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '../../../infrastructure/database/database.types.js';
import { DATABASE } from '../../../infrastructure/database/database.provider.js';
import { PlaceHoldOperation } from '../operations/place-hold.operation.js';
import { CaptureHoldOperation } from '../operations/capture-hold.operation.js';
import { ReleaseHoldOperation } from '../operations/release-hold.operation.js';
import { ExpireHoldOperation } from '../operations/expire-hold.operation.js';
import { FinancialHoldRepository } from '../repositories/hold.repository.js';
import {
  CaptureHoldRequest,
  ExpireHoldRequest,
  FinancialHoldOperationResult,
  FinancialHoldResult,
  PlaceHoldRequest,
  ReleaseHoldRequest,
} from '../types/financial-hold.types.js';

/**
 * Owns the transaction boundary for every Financial Hold operation.
 *
 * Operations receive the active transaction; repositories never commit on
 * their own. A fixed READ COMMITTED level guarantees the idempotency lookup
 * after the advisory lock observes the winning transaction's commit even if
 * the database default changes later.
 */
@Injectable()
export class FinancialHoldService {
  constructor(
    @Inject(DATABASE)
    private readonly db: Database,
    private readonly placeHoldOperation: PlaceHoldOperation,
    private readonly captureHoldOperation: CaptureHoldOperation,
    private readonly releaseHoldOperation: ReleaseHoldOperation,
    private readonly expireHoldOperation: ExpireHoldOperation,
    private readonly holdRepository: FinancialHoldRepository,
  ) {}

  async placeHold(input: PlaceHoldRequest): Promise<FinancialHoldResult> {
    return this.db.transaction(
      async (tx) => {
        return this.placeHoldOperation.execute(tx, input);
      },
      { isolationLevel: 'read committed' },
    );
  }

  async captureHold(
    input: CaptureHoldRequest,
  ): Promise<FinancialHoldOperationResult> {
    return this.db.transaction(
      async (tx) => {
        return this.captureHoldOperation.execute(tx, input);
      },
      { isolationLevel: 'read committed' },
    );
  }

  async releaseHold(
    input: ReleaseHoldRequest,
  ): Promise<FinancialHoldOperationResult> {
    return this.db.transaction(
      async (tx) => {
        return this.releaseHoldOperation.execute(tx, input);
      },
      { isolationLevel: 'read committed' },
    );
  }

  async expireHold(
    input: ExpireHoldRequest,
  ): Promise<FinancialHoldOperationResult> {
    return this.db.transaction(
      async (tx) => {
        return this.expireHoldOperation.execute(tx, input);
      },
      { isolationLevel: 'read committed' },
    );
  }

  /**
   * Read-only discovery for the automated expiry worker. The returned holds
   * are candidates only; eligibility is revalidated under row locks by
   * `expireHold`.
   */
  async findExpiredHolds(
    limit: number,
  ): Promise<Array<{ id: string; ledgerAccountId: string }>> {
    return this.holdRepository.findExpiredActiveHolds(limit);
  }

  /**
   * Read-only backlog snapshot for worker metrics: how many holds are still
   * due after a run and how old the oldest due hold is.
   */
  async findExpiredHoldBacklog(): Promise<{
    backlog: number;
    oldestAgeMs: number | null;
  }> {
    return this.holdRepository.findExpiredActiveHoldBacklog();
  }

  /**
   * Read-only reconciliation between hold reservations and account balance
   * projections. Intended for operational checks and reconciliation jobs.
   */
  async findHeldAmountDiscrepancies(limit = 100): Promise<
    Array<{
      ledgerAccountId: string;
      expectedHeldAmount: bigint;
      actualHeldAmount: bigint;
    }>
  > {
    return this.holdRepository.findHeldAmountDiscrepancies(limit);
  }
}
