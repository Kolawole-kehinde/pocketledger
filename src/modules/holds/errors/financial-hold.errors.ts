export type HoldPolicyErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_HOLD_STATE'
  | 'INVALID_ACCOUNT'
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