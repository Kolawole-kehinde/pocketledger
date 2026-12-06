import { LedgerAccountPurpose } from '../../ledger/types/balance.types.js';

export type FinancialHoldStatus = 'ACTIVE' | 'SETTLED' | 'RELEASED' | 'EXPIRED';

export type FinancialHoldTerminalReason =
  | 'SETTLED'
  | 'RELEASED'
  | 'EXPIRED';

export type HoldOperationType = 'PLACE' | 'CAPTURE' | 'RELEASE' | 'EXPIRE';

export type HoldActorType = 'USER' | 'ADMIN' | 'SYSTEM';

export interface HoldActor {
  type: HoldActorType;
  id: string | null;
}

export interface HoldEligibleAccount {
  id: string;
  ownerType: 'CUSTOMER' | 'SYSTEM';
  accountPurpose: LedgerAccountPurpose;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
  currency: string;
  normalBalance?: 'DEBIT' | 'CREDIT';
  allowNegativeBalance?: boolean | null;
}

export interface AccountBalanceProjectionSnapshot {
  ledgerAccountId: string;
  postedBalance: bigint;
  heldAmount: bigint;
}

export interface FinancialHoldSnapshot {
  id: string;
  ledgerAccountId: string;
  currency: string;
  amount: bigint;
  capturedAmount: bigint;
  releasedAmount: bigint;
  status: FinancialHoldStatus;
  expiresAt: Date | null;
}

export interface PlaceHoldPolicyInput {
  account: HoldEligibleAccount;
  projection: AccountBalanceProjectionSnapshot;
  currency: string;
  amount: bigint;
  expiresAt?: Date | null;
  actor: HoldActor;
  now: Date;
}

export interface CaptureHoldPolicyInput {
  hold: FinancialHoldSnapshot;
  account: HoldEligibleAccount;
  projection: AccountBalanceProjectionSnapshot;
  destinationAccount: HoldEligibleAccount;
  captureAmount: bigint;
  actor: HoldActor;
  now: Date;
}

export interface ReleaseHoldPolicyInput {
  hold: FinancialHoldSnapshot;
  account: HoldEligibleAccount;
  projection: AccountBalanceProjectionSnapshot;
  releaseAmount: bigint;
  actor: HoldActor;
  now: Date;
}

export interface ExpireHoldPolicyInput {
  hold: FinancialHoldSnapshot;
  account: HoldEligibleAccount;
  projection: AccountBalanceProjectionSnapshot;
  actor: HoldActor;
  now: Date;
}

export interface PlaceHoldRequest {
  ledgerAccountId: string;
  amount: bigint;
  currency: string;
  expiresAt?: Date | null;
  reference: string;
  reason: string;
  sourceModule: string;
  sourceReference: string;
  idempotencyScopeId: string;
  idempotencyKey: string;
  requestHash: string;

  actor: HoldActor;
}

export interface CaptureHoldRequest {
  holdId: string;
  /** Ledger account that receives the captured value. */
  destinationLedgerAccountId: string;
  amount: bigint;
  reference: string;
  reason: string;
  idempotencyScopeId: string;
  idempotencyKey: string;
  requestHash: string;
  actor: HoldActor;
}

export interface ReleaseHoldRequest {
  holdId: string;
  amount: bigint;
  reference: string;
  reason: string;
  idempotencyScopeId: string;
  idempotencyKey: string;
  requestHash: string;
  actor: HoldActor;
}

export interface ExpireHoldRequest {
  holdId: string;
  reference: string;
  reason: string;
  idempotencyScopeId: string;
  idempotencyKey: string;
  requestHash: string;
  actor: HoldActor;
}

export interface FinancialHoldResult {
  holdId: string;
  operationId: string;
  status: string;
  replayed: boolean;
}

export interface FinancialHoldOperationResult extends FinancialHoldResult {
  /** Populated for CAPTURE, which posts a journal; null otherwise. */
  journalTransactionId: string | null;
}
