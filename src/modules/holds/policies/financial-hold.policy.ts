import { HoldPolicyError } from '../errors/financial-hold.errors.js';
import type {
  CaptureHoldPolicyInput,
  ExpireHoldPolicyInput,
  FinancialHoldSnapshot,
  HoldEligibleAccount,
  PlaceHoldPolicyInput,
  ReleaseHoldPolicyInput,
} from '../types/financial-hold.types.js';



// -----------------------------------------------------------------------------
// Amount calculations
// -----------------------------------------------------------------------------

export function calculateHoldRemainingAmount(
  hold: Pick<
    FinancialHoldSnapshot,
    'amount' | 'capturedAmount' | 'releasedAmount'
  >,
): bigint {
  validateHoldAmountState(hold);

  return hold.amount - hold.capturedAmount - hold.releasedAmount;
}

export function validateHoldAmountState(
  hold: Pick<
    FinancialHoldSnapshot,
    'amount' | 'capturedAmount' | 'releasedAmount'
  >,
): void {
  if (
    hold.amount <= 0n ||
    hold.capturedAmount < 0n ||
    hold.releasedAmount < 0n ||
    hold.capturedAmount + hold.releasedAmount > hold.amount
  ) {
    throw new HoldPolicyError(
      'INVALID_HOLD_AMOUNT_STATE',
      'Hold amount state is invalid.',
    );
  }
}

// -----------------------------------------------------------------------------
// Account eligibility
// -----------------------------------------------------------------------------

export function validateHoldEligibleAccount(
  account: HoldEligibleAccount,
): void {
  if (
    account.ownerType !== 'CUSTOMER' ||
    account.accountPurpose !== 'SPENDABLE_WALLET'
  ) {
    throw new HoldPolicyError(
      'INVALID_ACCOUNT',
      'Financial holds are only permitted on customer spendable wallet accounts.',
    );
  }

  if (account.status !== 'ACTIVE') {
    throw new HoldPolicyError(
      'INVALID_ACCOUNT',
      'Account must be active to place or capture a financial hold.',
    );
  }
}

export function validateHoldAccountConsistency(
  hold: FinancialHoldSnapshot,
  account: HoldEligibleAccount,
): void {
  if (hold.ledgerAccountId !== account.id) {
    throw new HoldPolicyError(
      'INVALID_ACCOUNT',
      'Hold does not belong to the supplied ledger account.',
    );
  }

  if (hold.currency !== account.currency) {
    throw new HoldPolicyError(
      'CURRENCY_MISMATCH',
      'Hold currency does not match the ledger account currency.',
    );
  }
}

// -----------------------------------------------------------------------------
// Projection consistency
// -----------------------------------------------------------------------------

export function validateProjectionAccountConsistency(
  account: HoldEligibleAccount,
  projection: {
    ledgerAccountId: string;
    postedBalance: bigint;
    heldAmount: bigint;
  },
): void {
  if (projection.ledgerAccountId !== account.id) {
    throw new HoldPolicyError(
      'INVALID_ACCOUNT',
      'Balance projection does not belong to the supplied ledger account.',
    );
  }

  if (projection.heldAmount < 0n) {
    throw new HoldPolicyError(
      'INSUFFICIENT_HELD_AMOUNT',
      'Balance projection contains an invalid held amount.',
    );
  }
}

// -----------------------------------------------------------------------------
// PLACE
// -----------------------------------------------------------------------------

export function validatePlaceHoldPolicy(input: PlaceHoldPolicyInput): void {
  validateHoldEligibleAccount(input.account);
  validateProjectionAccountConsistency(input.account, input.projection);

  if (input.amount <= 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Hold amount must be greater than zero.',
    );
  }

  if (input.currency !== input.account.currency) {
    throw new HoldPolicyError(
      'CURRENCY_MISMATCH',
      'Hold currency must match the ledger account currency.',
    );
  }

  if (
    input.expiresAt != null &&
    input.expiresAt.getTime() <= input.now.getTime()
  ) {
    throw new HoldPolicyError(
      'HOLD_EXPIRED',
      'Hold expiry must be in the future.',
    );
  }

  const availableBalance =
    input.projection.postedBalance - input.projection.heldAmount;

  if (availableBalance < input.amount) {
    throw new HoldPolicyError(
      'INSUFFICIENT_AVAILABLE_BALANCE',
      'Insufficient available balance to place the hold.',
    );
  }
}

// -----------------------------------------------------------------------------
// CAPTURE
// -----------------------------------------------------------------------------

export function validateCaptureHoldPolicy(input: CaptureHoldPolicyInput): void {
  validateHoldEligibleAccount(input.account);
  validateHoldAccountConsistency(input.hold, input.account);
  validateProjectionAccountConsistency(input.account, input.projection);
  validateHoldAmountState(input.hold);

  if (input.captureAmount <= 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Capture amount must be greater than zero.',
    );
  }

  if (input.hold.status !== 'ACTIVE') {
    throw new HoldPolicyError(
      'INVALID_HOLD_STATE',
      'Only active holds can be captured.',
    );
  }

  if (
    input.hold.expiresAt != null &&
    input.hold.expiresAt.getTime() <= input.now.getTime()
  ) {
    throw new HoldPolicyError(
      'HOLD_EXPIRED',
      'Expired holds cannot be captured.',
    );
  }

  if (input.destinationAccount.currency !== input.hold.currency) {
    throw new HoldPolicyError(
      'CURRENCY_MISMATCH',
      'Destination account currency must match the hold currency.',
    );
  }

  if (input.destinationAccount.status !== 'ACTIVE') {
    throw new HoldPolicyError(
      'INVALID_ACCOUNT',
      'Destination account must be active.',
    );
  }

  const remainingAmount = calculateHoldRemainingAmount(input.hold);

  if (input.captureAmount > remainingAmount) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Capture amount exceeds the remaining hold amount.',
    );
  }

  if (input.projection.heldAmount < input.captureAmount) {
    throw new HoldPolicyError(
      'INSUFFICIENT_HELD_AMOUNT',
      'Balance projection does not contain sufficient held funds for capture.',
    );
  }
}

// -----------------------------------------------------------------------------
// RELEASE
// -----------------------------------------------------------------------------

export function validateReleaseHoldPolicy(input: ReleaseHoldPolicyInput): void {
  validateHoldAccountConsistency(input.hold, input.account);
  validateProjectionAccountConsistency(input.account, input.projection);
  validateHoldAmountState(input.hold);

  if (input.releaseAmount <= 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Release amount must be greater than zero.',
    );
  }

  if (input.hold.status !== 'ACTIVE') {
    throw new HoldPolicyError(
      'INVALID_HOLD_STATE',
      'Only active holds can be released.',
    );
  }

  const remainingAmount = calculateHoldRemainingAmount(input.hold);

  if (input.releaseAmount > remainingAmount) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Release amount exceeds the remaining hold amount.',
    );
  }

  if (input.projection.heldAmount < input.releaseAmount) {
    throw new HoldPolicyError(
      'INSUFFICIENT_HELD_AMOUNT',
      'Balance projection does not contain sufficient held funds for release.',
    );
  }
}

// -----------------------------------------------------------------------------
// EXPIRE
// -----------------------------------------------------------------------------

export function validateExpireHoldPolicy(input: ExpireHoldPolicyInput): void {
  validateHoldAccountConsistency(input.hold, input.account);
  validateProjectionAccountConsistency(input.account, input.projection);
  validateHoldAmountState(input.hold);

  if (input.hold.status !== 'ACTIVE') {
    throw new HoldPolicyError(
      'INVALID_HOLD_STATE',
      'Only active holds can expire.',
    );
  }

  if (input.hold.expiresAt == null) {
    throw new HoldPolicyError('HOLD_NOT_EXPIRED', 'Hold has no expiry time.');
  }

  if (input.hold.expiresAt.getTime() > input.now.getTime()) {
    throw new HoldPolicyError(
      'HOLD_NOT_EXPIRED',
      'Hold has not reached its expiry time.',
    );
  }

  const remainingAmount = calculateHoldRemainingAmount(input.hold);

  if (remainingAmount <= 0n) {
    throw new HoldPolicyError(
      'INVALID_HOLD_AMOUNT_STATE',
      'Expired hold has no remaining amount to release.',
    );
  }

  if (input.projection.heldAmount < remainingAmount) {
    throw new HoldPolicyError(
      'INSUFFICIENT_HELD_AMOUNT',
      'Balance projection does not contain sufficient held funds for expiry.',
    );
  }
}

// -----------------------------------------------------------------------------
// State calculations
// -----------------------------------------------------------------------------

export function calculateHoldStatusAfterCapture(
  hold: FinancialHoldSnapshot,
  captureAmount: bigint,
): 'ACTIVE' | 'SETTLED' {
  validateHoldAmountState(hold);

  if (captureAmount <= 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Capture amount must be greater than zero.',
    );
  }

  const remainingAfterCapture =
    calculateHoldRemainingAmount(hold) - captureAmount;

  if (remainingAfterCapture < 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Capture amount exceeds the remaining hold amount.',
    );
  }

  return remainingAfterCapture === 0n ? 'SETTLED' : 'ACTIVE';
}

export function calculateHoldStatusAfterRelease(
  hold: FinancialHoldSnapshot,
  releaseAmount: bigint,
): 'ACTIVE' | 'RELEASED' {
  validateHoldAmountState(hold);

  if (releaseAmount <= 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Release amount must be greater than zero.',
    );
  }

  const remainingAfterRelease =
    calculateHoldRemainingAmount(hold) - releaseAmount;

  if (remainingAfterRelease < 0n) {
    throw new HoldPolicyError(
      'INVALID_AMOUNT',
      'Release amount exceeds the remaining hold amount.',
    );
  }

  return remainingAfterRelease === 0n ? 'RELEASED' : 'ACTIVE';
}
