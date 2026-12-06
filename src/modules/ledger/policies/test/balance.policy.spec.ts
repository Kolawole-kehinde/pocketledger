import { describe, expect, it } from 'vitest';
import {
  InsufficientAvailableBalanceException,
  InvalidBalanceAccountConfigurationException,
  InvalidBalanceMovementException,
  NegativeBalanceNotAllowedException,
} from '../../errors/balance.errors.js';
import { BalancePolicy } from '../balance.policy.js';
import type {
  AggregatedAccountMovement,
  BalanceAccountContext,
  BalanceProjection,
} from '../../types/balance.types.js';

const policy = new BalancePolicy();

const account = (
  overrides: Partial<BalanceAccountContext> = {},
): BalanceAccountContext => ({
  id: '00000000-0000-4000-8000-000000000001',
  ownerType: 'CUSTOMER',
  accountPurpose: 'SPENDABLE_WALLET',
  normalBalance: 'CREDIT',
  ...overrides,
});

const movement = (
  overrides: Partial<AggregatedAccountMovement> = {},
): AggregatedAccountMovement => ({
  ledgerAccountId: '00000000-0000-4000-8000-000000000001',
  totalDebits: 100n,
  totalCredits: 0n,
  ...overrides,
});

const projection = (
  overrides: Partial<BalanceProjection> = {},
): BalanceProjection => ({
  ledgerAccountId: '00000000-0000-4000-8000-000000000001',
  totalDebits: 0n,
  totalCredits: 0n,
  postedBalance: 0n,
  heldAmount: 0n,
  version: 0n,
  lastEntryAt: null,
  ...overrides,
});

describe('BalancePolicy', () => {
  it('accepts valid customer and system account configurations', () => {
    expect(() =>
      policy.validateAccountConfiguration(account()),
    ).not.toThrow();
    expect(() =>
      policy.validateAccountConfiguration(
        account({ ownerType: 'CUSTOMER', accountPurpose: 'LOCKED_SAVINGS', normalBalance: 'CREDIT' }),
      ),
    ).not.toThrow();
    expect(() =>
      policy.validateAccountConfiguration(
        account({
          ownerType: 'SYSTEM',
          accountPurpose: 'SYSTEM_CASH',
          allowNegativeBalance: true,
        }),
      ),
    ).not.toThrow();
    expect(() =>
      policy.validateAccountConfiguration(
        account({
          ownerType: 'SYSTEM',
          accountPurpose: 'SYSTEM_REVENUE',
          normalBalance: 'CREDIT',
          allowNegativeBalance: false,
        }),
      ),
    ).not.toThrow();
    expect(() =>
      policy.validateAccountConfiguration(
        account({ ownerType: 'SYSTEM', accountPurpose: 'SYSTEM_CASH' }),
      ),
    ).toThrow(InvalidBalanceAccountConfigurationException);
  });

  it('rejects configurations that database constraints normally prevent', () => {
    expect(() =>
      policy.validateAccountConfiguration(
        account({ ownerType: 'CUSTOMER', accountPurpose: 'SYSTEM_CASH' }),
      ),
    ).toThrow(InvalidBalanceAccountConfigurationException);
    expect(() =>
      policy.validateAccountConfiguration(
        account({
          ownerType: 'SYSTEM',
          accountPurpose: 'SPENDABLE_WALLET',
          allowNegativeBalance: true,
        }),
      ),
    ).toThrow(InvalidBalanceAccountConfigurationException);
    expect(() =>
      policy.validateAccountConfiguration(account({ normalBalance: 'DEBIT' })),
    ).toThrow(InvalidBalanceAccountConfigurationException);
  });

  it('rejects zero and negative movements', () => {
    expect(() => policy.validateMovement(movement({ totalDebits: 0n }))).toThrow(
      InvalidBalanceMovementException,
    );
    expect(() =>
      policy.validateMovement(movement({ totalDebits: -1n, totalCredits: 2n })),
    ).toThrow(InvalidBalanceMovementException);
    expect(() => policy.validateMovement(movement())).not.toThrow();
  });

  it('calculates net deltas from the normal balance', () => {
    expect(
      policy.calculateNetDelta(
        account({ normalBalance: 'DEBIT' }),
        movement({ totalDebits: 300n, totalCredits: 100n }),
      ),
    ).toBe(200n);
    expect(
      policy.calculateNetDelta(
        account({ accountPurpose: 'LOCKED_SAVINGS', normalBalance: 'CREDIT' }),
        movement({ totalDebits: 100n, totalCredits: 300n }),
      ),
    ).toBe(200n);
  });

  it('enforces available balance only for spendable customer wallets', () => {
    expect(
      policy.validateAvailableBalance(account(), projection({ heldAmount: 300n }), 500n),
    ).toBe(200n);

    expect(() =>
      policy.validateAvailableBalance(account(), projection({ heldAmount: 300n }), 100n),
    ).toThrow(InsufficientAvailableBalanceException);

    expect(
      policy.validateAvailableBalance(
        account({ accountPurpose: 'LOCKED_SAVINGS', normalBalance: 'CREDIT' }),
        projection({ heldAmount: 300n }),
        -1_000n,
      ),
    ).toBe(-1_300n);
  });

  it('enforces the system definition negative-balance setting on the posted balance', () => {
    const systemAccount = account({
      ownerType: 'SYSTEM',
      accountPurpose: 'SYSTEM_CASH',
      allowNegativeBalance: false,
    });

    expect(() =>
      policy.validateAvailableBalance(systemAccount, projection(), -1n),
    ).toThrow(NegativeBalanceNotAllowedException);
    expect(
      policy.validateAvailableBalance(systemAccount, projection(), 0n),
    ).toBe(0n);
    expect(
      policy.validateAvailableBalance(
        account({ ...systemAccount, allowNegativeBalance: true }),
        projection(),
        -1n,
      ),
    ).toBe(-1n);
    expect(() =>
      policy.validateAvailableBalance(
        account({ ...systemAccount, allowNegativeBalance: undefined }),
        projection(),
        -1n,
      ),
    ).toThrow(NegativeBalanceNotAllowedException);
  });
});
