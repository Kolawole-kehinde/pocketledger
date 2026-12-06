import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseTransaction } from '../../../infrastructure/database/database.types.js';
import type {
  HoldOperation,
} from '../../../infrastructure/database/schema/index.js';
import { FinancialHoldRepository } from '../repositories/hold.repository.js';
import { BalanceRepository } from '../../ledger/repositories/balance.repository.js';
import { JournalTransactionRepository } from '../../ledger/repositories/journal-transaction.repository.js';
import type {
  ExpireHoldPolicyInput,
  ExpireHoldRequest,
  FinancialHoldOperationResult,
} from '../types/financial-hold.types.js';
import {
  calculateHoldRemainingAmount,
  calculateHoldStatusAfterExpire,
  calculateHoldTerminalReason,
  validateExpireHoldPolicy,
} from '../policies/financial-hold.policy.js';
import {
  FinancialHoldNotFoundError,
  HoldLedgerAccountNotFoundError,
  IdempotencyRequestMismatchError,
} from '../errors/financial-hold.errors.js';
import { BalanceProjectionMissingException } from '../../ledger/errors/balance.errors.js';

@Injectable()
export class ExpireHoldOperation {
  private readonly logger = new Logger(ExpireHoldOperation.name);

  constructor(
    private readonly holdRepository: FinancialHoldRepository,
    private readonly balanceRepository: BalanceRepository,
    private readonly journalTransactionRepository: JournalTransactionRepository,
  ) {}

  async execute(
    tx: DatabaseTransaction,
    input: ExpireHoldRequest,
  ): Promise<FinancialHoldOperationResult> {
    // 1. Serialize this idempotency tuple before the initial lookup.
    await this.holdRepository.acquireIdempotencyLock(
      input.idempotencyScopeId,
      'EXPIRE',
      input.idempotencyKey,
      tx,
    );

    // 2. Idempotency lookup after acquiring the tuple lock.
    const existingOperation =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'EXPIRE',
        input.idempotencyKey,
        tx,
      );

    if (existingOperation) {
      return this.resolveReplay(existingOperation, input.requestHash, tx);
    }

    // 3. Discover the held ledger account, then lock it.
    const holdSnapshot = await this.holdRepository.findHoldById(
      input.holdId,
      tx,
    );

    if (!holdSnapshot) {
      throw new FinancialHoldNotFoundError(input.holdId);
    }

    const lockedAccounts =
      await this.journalTransactionRepository.lockLedgerAccountsByIds(tx, [
        holdSnapshot.ledgerAccountId,
      ]);

    const account = lockedAccounts.find(
      (candidate) => candidate.id === holdSnapshot.ledgerAccountId,
    );

    if (!account) {
      throw new HoldLedgerAccountNotFoundError(holdSnapshot.ledgerAccountId);
    }

    // 4. Recheck idempotency after waiting for the account lock.
    const operationAfterAccountLock =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'EXPIRE',
        input.idempotencyKey,
        tx,
      );

    if (operationAfterAccountLock) {
      return this.resolveReplay(
        operationAfterAccountLock,
        input.requestHash,
        tx,
      );
    }

    // 5. Lock the hold row. EXPIRE, CAPTURE and RELEASE serialize here.
    const hold = await this.holdRepository.findHoldByIdForUpdate(
      input.holdId,
      tx,
    );

    if (!hold) {
      throw new FinancialHoldNotFoundError(input.holdId);
    }

    // 6. Lock the balance projection.
    await this.balanceRepository.ensureBalanceRows(tx, [account.id]);
    const projections = await this.balanceRepository.lockBalanceRows(tx, [
      account.id,
    ]);

    const projection = projections[0];

    if (!projection) {
      throw new BalanceProjectionMissingException(account.id);
    }

    // 7. Authoritative database time. The policy must not trust application
    //    or worker clocks for the expiry decision.
    const now = await this.holdRepository.getDatabaseNow(tx);

    // 8. Validate business rules against locked state.
    const policyInput: ExpireHoldPolicyInput = {
      hold: {
        id: hold.id,
        ledgerAccountId: hold.ledgerAccountId,
        currency: hold.currency,
        amount: hold.amount,
        capturedAmount: hold.capturedAmount,
        releasedAmount: hold.releasedAmount,
        status: hold.status,
        expiresAt: hold.expiresAt,
      },
      account: {
        id: account.id,
        ownerType: account.ownerType,
        accountPurpose: account.accountPurpose,
        status: account.status,
        currency: account.currency,
      },
      projection: {
        ledgerAccountId: projection.ledgerAccountId,
        postedBalance: projection.postedBalance,
        heldAmount: projection.heldAmount,
      },
      actor: input.actor,
      now,
    };

    validateExpireHoldPolicy(policyInput);

    // Expiry releases exactly what is still reserved.
    const remainingAmount = calculateHoldRemainingAmount(hold);
    const newReleasedAmount = hold.releasedAmount + remainingAmount;

    // Design B: a hold that captured part of its amount settles when the
    // remainder expires; only a never-captured hold becomes EXPIRED.
    const newStatus = calculateHoldStatusAfterExpire(hold);
    const terminalReason = calculateHoldTerminalReason(newStatus);

    // 9. Release the remaining reservation from the projection.
    await this.holdRepository.decrementHeldAmount(
      {
        ledgerAccountId: account.id,
        amount: remainingAmount,
        updatedAt: now,
      },
      tx,
    );

    // 10. Persist released amount and the derived terminal status.
    const updatedHold = await this.holdRepository.updateHoldAmounts(
      {
        holdId: hold.id,
        newCapturedAmount: hold.capturedAmount,
        newReleasedAmount,
        status: newStatus,
        terminalReason,
        updatedAt: now,
      },
      tx,
    );

    // 11. Record immutable EXPIRE history. EXPIRE never posts a journal.
    const sequenceNumber =
      await this.holdRepository.allocateNextOperationSequenceNumber(
        hold.id,
        tx,
      );

    const operation = await this.holdRepository.createHoldOperation(
      {
        id: randomUUID(),
        holdId: hold.id,
        currency: hold.currency,
        reference: input.reference,
        operationType: 'EXPIRE',
        amount: remainingAmount,
        sequenceNumber,
        idempotencyScopeId: input.idempotencyScopeId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        actorType: input.actor.type,
        actorId: input.actor.id,
        journalTransactionId: null,
        resultingStatus: updatedHold.status,
        reason: input.reason,
        createdAt: now,
      },
      tx,
    );

    this.logger.debug(
      `EXPIRE committed hold=${hold.id} operation=${operation.id} ` +
        `released=${remainingAmount.toString()} status=${updatedHold.status}`,
    );

    return this.toResult(operation, false);
  }

  private async resolveReplay(
    existingOperation: HoldOperation,
    requestHash: string,
    _tx: DatabaseTransaction,
  ): Promise<FinancialHoldOperationResult> {
    if (existingOperation.requestHash !== requestHash) {
      throw new IdempotencyRequestMismatchError();
    }

    this.logger.debug(
      `EXPIRE replay hold=${existingOperation.holdId} ` +
        `operation=${existingOperation.id} ` +
        `status=${existingOperation.resultingStatus}`,
    );

    return this.toResult(existingOperation, true);
  }

  private toResult(
    operation: HoldOperation,
    replayed: boolean,
  ): FinancialHoldOperationResult {
    return {
      holdId: operation.holdId,
      operationId: operation.id,
      status: operation.resultingStatus,
      replayed,
      journalTransactionId: operation.journalTransactionId,
    };
  }
}
