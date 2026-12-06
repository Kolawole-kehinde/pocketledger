import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseTransaction } from '../../../infrastructure/database/database.types.js';
import type {
  HoldOperation,
} from '../../../infrastructure/database/schema/index.js';
import { FinancialHoldRepository } from '../repositories/hold.repository.js';
import { BalanceRepository } from '../../ledger/repositories/balance.repository.js';
import { JournalTransactionRepository } from '../../ledger/repositories/journal-transaction.repository.js';
import { JournalTransactionService } from '../../ledger/services/journal-transaction.service.js';
import type {
  CaptureHoldPolicyInput,
  CaptureHoldRequest,
  FinancialHoldOperationResult,
} from '../types/financial-hold.types.js';
import {
  calculateHoldRemainingAmount,
  calculateHoldStatusAfterCapture,
  calculateHoldTerminalReason,
  validateCaptureHoldPolicy,
} from '../policies/financial-hold.policy.js';
import {
  CaptureDestinationAccountNotFoundError,
  FinancialHoldNotFoundError,
  HoldLedgerAccountNotFoundError,
  IdempotencyRequestMismatchError,
} from '../errors/financial-hold.errors.js';
import { BalanceProjectionMissingException } from '../../ledger/errors/balance.errors.js';

const POSTING_SOURCE_MODULE = 'financial-hold';
const CAPTURE_POSTING_PURPOSE = 'FINANCIAL_HOLD_CAPTURE';

@Injectable()
export class CaptureHoldOperation {
  private readonly logger = new Logger(CaptureHoldOperation.name);

  constructor(
    private readonly holdRepository: FinancialHoldRepository,
    private readonly balanceRepository: BalanceRepository,
    private readonly journalTransactionRepository: JournalTransactionRepository,
    private readonly journalTransactionService: JournalTransactionService,
  ) {}

  async execute(
    tx: DatabaseTransaction,
    input: CaptureHoldRequest,
  ): Promise<FinancialHoldOperationResult> {
    // 1. Serialize this idempotency tuple before the initial lookup.
    await this.holdRepository.acquireIdempotencyLock(
      input.idempotencyScopeId,
      'CAPTURE',
      input.idempotencyKey,
      tx,
    );

    // 2. Idempotency lookup after acquiring the tuple lock.
    const existingOperation =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'CAPTURE',
        input.idempotencyKey,
        tx,
      );

    if (existingOperation) {
      return this.resolveReplay(existingOperation, input.requestHash, tx);
    }

    // 3. Read the hold without a lock only to discover its ledger account.
    //    The authoritative state is re-read under FOR UPDATE below.
    const holdSnapshot = await this.holdRepository.findHoldById(
      input.holdId,
      tx,
    );

    if (!holdSnapshot) {
      throw new FinancialHoldNotFoundError(input.holdId);
    }

    // 4. Lock the held account and the capture destination in the global
    //    account-ID order used by the ledger posting engine.
    const lockedAccounts =
      await this.journalTransactionRepository.lockLedgerAccountsByIds(tx, [
        holdSnapshot.ledgerAccountId,
        input.destinationLedgerAccountId,
      ]);

    const account = lockedAccounts.find(
      (candidate) => candidate.id === holdSnapshot.ledgerAccountId,
    );

    if (!account) {
      throw new HoldLedgerAccountNotFoundError(holdSnapshot.ledgerAccountId);
    }

    const destinationAccount = lockedAccounts.find(
      (candidate) => candidate.id === input.destinationLedgerAccountId,
    );

    if (!destinationAccount) {
      throw new CaptureDestinationAccountNotFoundError(
        input.destinationLedgerAccountId,
      );
    }

    const accountConfigs =
      await this.journalTransactionRepository.findAccountCaptureConfigurationsByIds(
        tx,
        lockedAccounts.map((candidate) => candidate.id),
      );
    const sourceConfig = accountConfigs.get(account.id);
    const destinationConfig = accountConfigs.get(destinationAccount.id);

    if (!sourceConfig || !destinationConfig) {
      throw new Error('Ledger account configuration missing for capture.');
    }

    // 5. Recheck idempotency after waiting for the account locks. A concurrent
    //    duplicate may have committed while this request was blocked.
    const operationAfterAccountLock =
      await this.holdRepository.findOperationByIdempotencyKey(
        input.idempotencyScopeId,
        'CAPTURE',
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

    // 6. Lock the hold row. Concurrent CAPTURE, RELEASE and EXPIRE requests
    //    for the same hold serialize here, after the account lock.
    const hold = await this.holdRepository.findHoldByIdForUpdate(
      input.holdId,
      tx,
    );

    if (!hold) {
      throw new FinancialHoldNotFoundError(input.holdId);
    }

    // 7. Lock the balance projections in account-ID order, matching the
    //    posting engine and preventing lock-order inversion.
    const balanceAccountIds = [account.id, destinationAccount.id];
    await this.balanceRepository.ensureBalanceRows(tx, balanceAccountIds);
    const projections = await this.balanceRepository.lockBalanceRows(
      tx,
      balanceAccountIds,
    );

    const projection = projections.find(
      (candidate) => candidate.ledgerAccountId === account.id,
    );

    if (!projection) {
      throw new BalanceProjectionMissingException(account.id);
    }

    // 8. Authoritative database time for the expiry check.
    const now = await this.holdRepository.getDatabaseNow(tx);

    // 9. Validate all business rules against locked, trusted database state.
    const policyInput: CaptureHoldPolicyInput = {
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
        normalBalance: sourceConfig.normalBalance,
      },
      projection: {
        ledgerAccountId: projection.ledgerAccountId,
        postedBalance: projection.postedBalance,
        heldAmount: projection.heldAmount,
      },
      destinationAccount: {
        id: destinationAccount.id,
        ownerType: destinationAccount.ownerType,
        accountPurpose: destinationAccount.accountPurpose,
        status: destinationAccount.status,
        currency: destinationAccount.currency,
        normalBalance: destinationConfig.normalBalance,
        allowNegativeBalance: destinationConfig.allowNegativeBalance,
      },
      captureAmount: input.amount,
      actor: input.actor,
      now,
    };

    validateCaptureHoldPolicy(policyInput);

    const remainingAmount = calculateHoldRemainingAmount(hold);
    const newCapturedAmount = hold.capturedAmount + input.amount;
    const newStatus = calculateHoldStatusAfterCapture(hold, input.amount);
    const terminalReason = calculateHoldTerminalReason(newStatus);

    // 10. Release the captured portion of the reservation before posting.
    //     The ledger balance policy computes available balance as
    //     posted_balance - held_amount; the reservation must be reduced first
    //     so a valid capture of held funds is not rejected as an overdraft.
    //     Both statements are inside this transaction, so a posting failure
    //     rolls the reduction back.
    await this.holdRepository.decrementHeldAmount(
      {
        ledgerAccountId: account.id,
        amount: input.amount,
        updatedAt: now,
      },
      tx,
    );

    // 11. Post the actual financial movement through the ledger engine.
    //     The operation ID is the unique source reference for the journal.
    const operationId = randomUUID();
    const journal =
      await this.journalTransactionService.postJournalWithinTransaction(tx, {
        sourceModule: POSTING_SOURCE_MODULE,
        sourceReference: operationId,
        postingPurpose: CAPTURE_POSTING_PURPOSE,
        transactionType: 'PAYMENT',
        entries: [
          {
            // Captured value leaves the customer's wallet (debit the customer
            // liability) and is recognised by the platform destination.
            ledgerAccountId: account.id,
            direction: 'DEBIT',
            amount: input.amount,
          },
          {
            ledgerAccountId: destinationAccount.id,
            direction: 'CREDIT',
            amount: input.amount,
          },
        ],
      });

    // 12. Persist the hold's captured amount and derived status.
    const updatedHold = await this.holdRepository.updateHoldAmounts(
      {
        holdId: hold.id,
        newCapturedAmount,
        newReleasedAmount: hold.releasedAmount,
        status: newStatus,
        terminalReason,
        updatedAt: now,
      },
      tx,
    );

    // 13. Record immutable CAPTURE history linked to the posted journal.
    const sequenceNumber =
      await this.holdRepository.allocateNextOperationSequenceNumber(
        hold.id,
        tx,
      );

    const operation = await this.holdRepository.createHoldOperation(
      {
        id: operationId,
        holdId: hold.id,
        currency: hold.currency,
        reference: input.reference,
        operationType: 'CAPTURE',
        amount: input.amount,
        sequenceNumber,
        idempotencyScopeId: input.idempotencyScopeId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        actorType: input.actor.type,
        actorId: input.actor.id,
        journalTransactionId: journal.id,
        resultingStatus: updatedHold.status,
        reason: input.reason,
        createdAt: now,
      },
      tx,
    );

    this.logger.debug(
      `CAPTURE committed hold=${hold.id} operation=${operation.id} ` +
        `journal=${journal.id} amount=${input.amount.toString()} ` +
        `remaining=${(remainingAmount - input.amount).toString()} ` +
        `status=${updatedHold.status}`,
    );

    return {
      holdId: updatedHold.id,
      operationId: operation.id,
      status: updatedHold.status,
      replayed: false,
      journalTransactionId: journal.id,
    };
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
      `CAPTURE replay hold=${existingOperation.holdId} ` +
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
