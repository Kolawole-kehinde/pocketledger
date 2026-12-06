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
  FinancialHoldOperationResult,
  ReleaseHoldPolicyInput,
  ReleaseHoldRequest,
} from '../types/financial-hold.types.js';
import {
  calculateHoldRemainingAmount,
  calculateHoldStatusAfterRelease,
  calculateHoldTerminalReason,
  validateReleaseHoldPolicy,
} from '../policies/financial-hold.policy.js';
import {
  FinancialHoldNotFoundError,
  HoldLedgerAccountNotFoundError,
  IdempotencyRequestMismatchError,
} from '../errors/financial-hold.errors.js';
import { BalanceProjectionMissingException } from '../../ledger/errors/balance.errors.js';

@Injectable()
export class ReleaseHoldOperation {
  private readonly logger = new Logger(ReleaseHoldOperation.name);

  constructor(
    private readonly holdRepository: FinancialHoldRepository,
    private readonly balanceRepository: BalanceRepository,
    private readonly journalTransactionRepository: JournalTransactionRepository,
  ) {}

  async execute(
    tx: DatabaseTransaction,
    input: ReleaseHoldRequest,
  ): Promise<FinancialHoldOperationResult> {
    // 1. Serialize this idempotency tuple before the initial lookup.
    await this.holdRepository.acquireIdempotencyLock(
      input.idempotencyScopeId,
      'RELEASE',
      input.idempotencyKey,
      tx,
    );

    // 2. Idempotency lookup after acquiring the tuple lock.
    const existingOperation =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'RELEASE',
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
        'RELEASE',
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

    // 5. Lock the hold row. RELEASE, CAPTURE and EXPIRE serialize here.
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

    // 7. Authoritative database time.
    const now = await this.holdRepository.getDatabaseNow(tx);

    // 8. Validate business rules against locked state.
    const policyInput: ReleaseHoldPolicyInput = {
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
      releaseAmount: input.amount,
      actor: input.actor,
      now,
    };

    validateReleaseHoldPolicy(policyInput);

    const remainingAmount = calculateHoldRemainingAmount(hold);
    const newReleasedAmount = hold.releasedAmount + input.amount;
    const newStatus = calculateHoldStatusAfterRelease(hold, input.amount);
    const terminalReason = calculateHoldTerminalReason(newStatus);

    // 9. Give the released reservation back to the available balance.
    await this.holdRepository.decrementHeldAmount(
      {
        ledgerAccountId: account.id,
        amount: input.amount,
        updatedAt: now,
      },
      tx,
    );

    // 10. Persist released amount and derived status.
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

    // 11. Record immutable RELEASE history. RELEASE never posts a journal.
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
        operationType: 'RELEASE',
        amount: input.amount,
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
      `RELEASE committed hold=${hold.id} operation=${operation.id} ` +
        `amount=${input.amount.toString()} ` +
        `remaining=${(remainingAmount - input.amount).toString()} ` +
        `status=${updatedHold.status}`,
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
      `RELEASE replay hold=${existingOperation.holdId} ` +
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
