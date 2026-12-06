import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseTransaction } from '../../../infrastructure/database/database.types.js';
import { FinancialHoldRepository } from '../repositories/hold.repository.js';
import { BalanceRepository } from '../../ledger/repositories/balance.repository.js';
import { JournalTransactionRepository } from '../../ledger/repositories/journal-transaction.repository.js';
import type {
  PlaceHoldRequest,
  FinancialHoldResult,
  PlaceHoldPolicyInput,
} from '../types/financial-hold.types.js';
import { validatePlaceHoldPolicy } from '../policies/financial-hold.policy.js';
import {
  HoldLedgerAccountNotFoundError,
  IdempotencyRequestMismatchError,
} from '../errors/financial-hold.errors.js';
import { BalanceProjectionMissingException } from '../../ledger/errors/balance.errors.js';
import type { HoldOperation } from '../../../infrastructure/database/schema/index.js';

@Injectable()
export class PlaceHoldOperation {
  constructor(
    private readonly holdRepository: FinancialHoldRepository,
    private readonly balanceRepository: BalanceRepository,
    private readonly journalTransactionRepository: JournalTransactionRepository,
  ) {}

  async execute(
    tx: DatabaseTransaction,
    input: PlaceHoldRequest,
  ): Promise<FinancialHoldResult> {
    // 1. Serialize this idempotency tuple before performing the lookup.
    // Account row locks only cover requests targeting the same account; this
    // advisory lock also covers duplicates targeting different accounts.
    await this.holdRepository.acquireIdempotencyLock(
      input.idempotencyScopeId,
      'PLACE',
      input.idempotencyKey,
      tx,
    );

    // 2. Check idempotency after acquiring the tuple lock.
    const existingOperation =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'PLACE',
        input.idempotencyKey,
        tx,
      );

    if (existingOperation) {
      return this.resolveReplay(existingOperation, input.requestHash, tx);
    }

    // 3. Lock the ledger account.
    // This serializes PLACE requests targeting the same account.
    const accounts =
      await this.journalTransactionRepository.lockLedgerAccountsByIds(tx, [
        input.ledgerAccountId,
      ]);

    const account = accounts[0];

    if (!account) {
      throw new HoldLedgerAccountNotFoundError(input.ledgerAccountId);
    }

    // 4. Recheck idempotency after acquiring the account lock.
    // A concurrent request for the same account may have committed
    // while this request was waiting for the lock.
    const operationAfterLock =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'PLACE',
        input.idempotencyKey,
        tx,
      );

    if (operationAfterLock) {
      return this.resolveReplay(operationAfterLock, input.requestHash, tx);
    }

    // 5. Ensure balance projection exists.
    await this.balanceRepository.ensureBalanceRows(tx, [account.id]);

    // 6. Lock balance projection.
    const projections = await this.balanceRepository.lockBalanceRows(tx, [
      account.id,
    ]);

    const projection = projections[0];

    if (!projection) {
      throw new BalanceProjectionMissingException(account.id);
    }

    // 7. Authoritative database time. The policy must not depend on the
    //    application clock for availability or expiry decisions.
    const now = await this.holdRepository.getDatabaseNow(tx);

    // 8. Construct policy input using trusted database data.
    const policyInput: PlaceHoldPolicyInput = {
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
      currency: input.currency,
      amount: input.amount,
      expiresAt: input.expiresAt,
      actor: input.actor,
      now,
    };

    // 9. Validate business rules, including actor identity.
    validatePlaceHoldPolicy(policyInput);

    // 10. Create financial hold.
    const hold = await this.holdRepository.createHold(
      {
        id: randomUUID(),
        ledgerAccountId: account.id,
        currency: input.currency,
        reference: input.reference,
        amount: input.amount,
        reason: input.reason,
        sourceModule: input.sourceModule,
        sourceReference: input.sourceReference,
        capturedAmount: 0n,
        releasedAmount: 0n,
        status: 'ACTIVE',
        expiresAt: input.expiresAt ?? null,
        createdBy: input.actor.type === 'SYSTEM' ? null : input.actor.id,
        createdAt: now,
        updatedAt: now,
      },
      tx,
    );

    // 11. Increase reserved funds in the balance projection.
    await this.holdRepository.incrementHeldAmount(
      {
        ledgerAccountId: account.id,
        amount: input.amount,
        updatedAt: now,
      },
      tx,
    );

    // 12. Record immutable PLACE operation history.
    const operation = await this.holdRepository.createHoldOperation(
      {
        id: randomUUID(),
        holdId: hold.id,
        currency: hold.currency,
        reference: input.reference,
        operationType: 'PLACE',
        amount: input.amount,
        sequenceNumber: 1,
        idempotencyScopeId: input.idempotencyScopeId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        actorType: input.actor.type,
        actorId: input.actor.id,
        journalTransactionId: null,
        resultingStatus: hold.status,
        reason: input.reason,
        createdAt: now,
      },
      tx,
    );

    // 13. Return result.
    return {
      holdId: hold.id,
      operationId: operation.id,
      status: hold.status,
      replayed: false,
    };
  }

  private async resolveReplay(
    existingOperation: HoldOperation,
    requestHash: string,
    _tx: DatabaseTransaction,
  ): Promise<FinancialHoldResult> {
    // 1. Ensure the same idempotency key was not reused
    // for a different request.
    if (existingOperation.requestHash !== requestHash) {
      throw new IdempotencyRequestMismatchError();
    }

    // 2. Return the outcome recorded by the original operation. Re-reading the
    //    hold would leak its later lifecycle state into a replayed response.
    return {
      holdId: existingOperation.holdId,
      operationId: existingOperation.id,
      status: existingOperation.resultingStatus,
      replayed: true,
    };
  }
}
