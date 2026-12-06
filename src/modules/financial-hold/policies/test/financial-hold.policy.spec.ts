import { describe, expect, it } from 'vitest';
import {
  validateHoldActor,
  validatePlaceHoldPolicy,
} from '../financial-hold.policy.js';
import type {
  HoldActor,
  PlaceHoldPolicyInput,
} from '../../types/financial-hold.types.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_ID = '00000000-0000-4000-8000-000000000002';
const NON_SYSTEM_ID = '00000000-0000-4000-8000-000000000003';

const actor = (overrides: Partial<HoldActor> = {}): HoldActor => ({
  type: 'USER',
  id: USER_ID,
  ...overrides,
});

const placeHoldInput = (actor: HoldActor): PlaceHoldPolicyInput => ({
  account: {
    id: USER_ID,
    ownerType: 'CUSTOMER',
    accountPurpose: 'SPENDABLE_WALLET',
    status: 'ACTIVE',
    currency: 'NGN',
  },
  projection: {
    ledgerAccountId: USER_ID,
    postedBalance: 1_000n,
    heldAmount: 0n,
  },
  currency: 'NGN',
  amount: 100n,
  expiresAt: null,
  actor,
  now: new Date('2026-01-01T00:00:00.000Z'),
});

describe('validateHoldActor', () => {
  it('should accept a SYSTEM actor with a null ID', () => {
    expect(() =>
      validateHoldActor(actor({ type: 'SYSTEM', id: null })),
    ).not.toThrow();
  });

  it('should reject a SYSTEM actor with a non-null ID', () => {
    expect(() =>
      validateHoldActor(actor({ type: 'SYSTEM', id: NON_SYSTEM_ID })),
    ).toThrow('SYSTEM actors must not have a user ID.');
  });

  it('should reject a USER actor with a null ID', () => {
    expect(() => validateHoldActor(actor({ id: null }))).toThrow(
      'USER actors must have a user ID.',
    );
  });

  it('should reject an ADMIN actor with a null ID', () => {
    expect(() => validateHoldActor(actor({ type: 'ADMIN', id: null }))).toThrow(
      'ADMIN actors must have a user ID.',
    );
  });

  it('should accept a USER actor with a valid UUID', () => {
    expect(() => validateHoldActor(actor({ id: USER_ID }))).not.toThrow();
  });

  it('should accept an ADMIN actor with a valid UUID', () => {
    expect(() =>
      validateHoldActor(actor({ type: 'ADMIN', id: ADMIN_ID })),
    ).not.toThrow();
  });
});

describe('validatePlaceHoldPolicy actor integration', () => {
  it('should validate actor identity when validating a place-hold policy', () => {
    expect(() =>
      validatePlaceHoldPolicy(
        placeHoldInput(actor({ type: 'SYSTEM', id: null })),
      ),
    ).not.toThrow();
    expect(() =>
      validatePlaceHoldPolicy(placeHoldInput(actor({ id: USER_ID }))),
    ).not.toThrow();
    expect(() =>
      validatePlaceHoldPolicy(
        placeHoldInput(actor({ type: 'ADMIN', id: ADMIN_ID })),
      ),
    ).not.toThrow();

    expect(() =>
      validatePlaceHoldPolicy(
        placeHoldInput(actor({ type: 'SYSTEM', id: NON_SYSTEM_ID })),
      ),
    ).toThrow('SYSTEM actors must not have a user ID.');
    expect(() =>
      validatePlaceHoldPolicy(placeHoldInput(actor({ id: null }))),
    ).toThrow('USER actors must have a user ID.');
    expect(() =>
      validatePlaceHoldPolicy(
        placeHoldInput(actor({ type: 'ADMIN', id: null })),
      ),
    ).toThrow('ADMIN actors must have a user ID.');
  });
});
