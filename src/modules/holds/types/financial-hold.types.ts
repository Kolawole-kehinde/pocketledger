import { LedgerAccountPurpose } from "../../ledger/types/balance.types.js";


export type FinancialHoldStatus =
  | 'ACTIVE'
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
  now: Date;
}