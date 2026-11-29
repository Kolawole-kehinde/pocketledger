import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type {
  FinancialHoldStatus,
  HoldActorType,
  HoldOperationType,
} from '../types/financial-hold.types.js';

// ============================================================================
// 400 BAD REQUEST — Invalid input shape, amounts, timestamps, or actor data
// ============================================================================

export class InvalidHoldAmountException extends BadRequestException {
  constructor(operation: HoldOperationType, amount: bigint) {
    super({
      code: 'INVALID_HOLD_AMOUNT',
      message: `${operation} amount must be greater than zero.`,
      operation,
      amount: amount.toString(),
    });
  }
}

export class HoldAmountExceedsRemainingException extends BadRequestException {
  constructor(params: {
    holdId: string;
    operation: Extract<HoldOperationType, 'CAPTURE' | 'RELEASE'>;
    requestedAmount: bigint;
    remainingAmount: bigint;
  }) {
    super({
      code: 'HOLD_AMOUNT_EXCEEDS_REMAINING',
      message: `${params.operation} amount exceeds remaining hold balance.`,
      holdId: params.holdId,
      operation: params.operation,
      requestedAmount: params.requestedAmount.toString(),
      remainingAmount: params.remainingAmount.toString(),
    });
  }
}

export class InvalidHoldExpiryException extends BadRequestException {
  constructor(expiresAt: Date, now: Date) {
    super({
      code: 'INVALID_HOLD_EXPIRY',
      message: 'Hold expiration timestamp must be in the future.',
      expiresAt: expiresAt.toISOString(),
      now: now.toISOString(),
    });
  }
}

export class InvalidHoldActorException extends BadRequestException {
  constructor(actorType: HoldActorType, message: string) {
    super({
      code: 'INVALID_HOLD_ACTOR',
      message,
      actorType,
    });
  }
}

// ============================================================================
// 404 NOT FOUND — Missing hold or target ledger account
// ============================================================================

export class FinancialHoldNotFoundException extends NotFoundException {
  constructor(holdId: string) {
    super({
      code: 'FINANCIAL_HOLD_NOT_FOUND',
      message: `Financial hold ${holdId} was not found.`,
      holdId,
    });
  }
}

export class HoldLedgerAccountNotFoundException extends NotFoundException {
  constructor(ledgerAccountId: string) {
    super({
      code: 'HOLD_LEDGER_ACCOUNT_NOT_FOUND',
      message: `Ledger account ${ledgerAccountId} was not found.`,
      ledgerAccountId,
    });
  }
}

// ============================================================================
// 409 CONFLICT — Business state, eligibility, expiration, or idempotency
// ============================================================================

export class HoldIneligibleAccountException extends ConflictException {
  constructor(
    ledgerAccountId: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super({
      code: 'HOLD_INELIGIBLE_ACCOUNT',
      message,
      ledgerAccountId,
      ...details,
    });
  }
}

export class HoldInsufficientAvailableBalanceException extends ConflictException {
  constructor(params: {
    ledgerAccountId: string;
    availableBalance: bigint;
    requestedAmount: bigint;
  }) {
    super({
      code: 'INSUFFICIENT_AVAILABLE_BALANCE',
      message: 'Insufficient available balance to place financial hold.',
      ledgerAccountId: params.ledgerAccountId,
      availableBalance: params.availableBalance.toString(),
      requestedAmount: params.requestedAmount.toString(),
    });
  }
}

export class InvalidHoldStateException extends ConflictException {
  constructor(
    holdId: string,
    status: FinancialHoldStatus,
    message: string,
  ) {
    super({
      code: 'INVALID_HOLD_STATE',
      message,
      holdId,
      status,
    });
  }
}

export class HoldExpiredException extends ConflictException {
  constructor(holdId: string, expiresAt: Date) {
    super({
      code: 'HOLD_EXPIRED',
      message: `Financial hold ${holdId} has expired and cannot be captured.`,
      holdId,
      expiresAt: expiresAt.toISOString(),
    });
  }
}

export class HoldNotYetExpiredException extends ConflictException {
  constructor(holdId: string, expiresAt: Date | null, now: Date) {
    super({
      code: 'HOLD_NOT_YET_EXPIRED',
      message: `Financial hold ${holdId} is not yet eligible for expiry.`,
      holdId,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      now: now.toISOString(),
    });
  }
}

export class HoldIdempotencyConflictException extends ConflictException {
  constructor(params: {
    idempotencyScopeId: string;
    operationType: HoldOperationType;
    idempotencyKey: string;
  }) {
    super({
      code: 'HOLD_IDEMPOTENCY_CONFLICT',
      message:
        'Idempotency key has already been used with a different request payload.',
      idempotencyScopeId: params.idempotencyScopeId,
      operationType: params.operationType,
      idempotencyKey: params.idempotencyKey,
    });
  }
}

// ============================================================================
// 500 INTERNAL SERVER ERROR — Projection or invariant corruption
// ============================================================================

export class HoldProjectionMissingException extends InternalServerErrorException {
  constructor(ledgerAccountId: string) {
    super({
      code: 'HOLD_PROJECTION_MISSING',
      message: 'Balance projection is missing for hold ledger account.',
      ledgerAccountId,
    });
  }
}

export class HoldProjectionInvariantException extends InternalServerErrorException {
  constructor(params: {
    holdId: string;
    ledgerAccountId: string;
    heldAmount: bigint;
    requiredHeldAmount: bigint;
  }) {
    super({
      code: 'HOLD_PROJECTION_INVARIANT_VIOLATION',
      message:
        'Account heldAmount projection is lower than the hold operation amount.',
      holdId: params.holdId,
      ledgerAccountId: params.ledgerAccountId,
      heldAmount: params.heldAmount.toString(),
      requiredHeldAmount: params.requiredHeldAmount.toString(),
    });
  }
}
