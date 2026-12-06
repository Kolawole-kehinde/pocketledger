import { ConflictException, NotFoundException } from '@nestjs/common';

export type HoldPolicyErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_HOLD_STATE'
  | 'INVALID_ACCOUNT'
  | 'INVALID_ACTOR'
  | 'INVALID_CAPTURE_DESTINATION'
  | 'CURRENCY_MISMATCH'
  | 'INSUFFICIENT_AVAILABLE_BALANCE'
  | 'INSUFFICIENT_HELD_AMOUNT'
  | 'HOLD_EXPIRED'
  | 'HOLD_NOT_EXPIRED'
  | 'INVALID_HOLD_AMOUNT_STATE';

export class HoldPolicyError extends Error {
  constructor(
    public readonly code: HoldPolicyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HoldPolicyError';
  }
}

export class FinancialHoldNotFoundError extends NotFoundException {
  constructor(holdId: string) {
    super({
      code: 'FINANCIAL_HOLD_NOT_FOUND',
      message: 'Financial hold was not found.',
      holdId,
    });
  }
}

export class HoldLedgerAccountNotFoundError extends NotFoundException {
  constructor(ledgerAccountId: string) {
    super({
      code: 'HOLD_LEDGER_ACCOUNT_NOT_FOUND',
      message: 'Ledger account referenced by the financial hold was not found.',
      ledgerAccountId,
    });
  }
}

export class CaptureDestinationAccountNotFoundError extends NotFoundException {
  constructor(ledgerAccountId: string) {
    super({
      code: 'CAPTURE_DESTINATION_ACCOUNT_NOT_FOUND',
      message: 'Capture destination ledger account was not found.',
      ledgerAccountId,
    });
  }
}

/**
 * Raised when an idempotency tuple is replayed with a different request
 * fingerprint. The original operation is left untouched.
 */
export class IdempotencyRequestMismatchError extends ConflictException {
  constructor() {
    super({
      code: 'IDEMPOTENCY_REQUEST_MISMATCH',
      message: 'Idempotency key was reused with a different request.',
    });
  }
}
